import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ThinkingLevel, Type } from "@google/genai";
import { getGeminiClient } from "./geminiClient.ts";
import {
  loadPolicies,
  type PolicyDocument,
  type PolicySection,
  verifyQuoteInDocument,
} from "./policyLoader.ts";

async function withTimeout<T>(label: string, ms: number, promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`[${label}] Timed out after ${ms}ms (503/slow)`)), ms)
    ),
  ]);
}

const modelCooldownUntil = new Map<string, number>();

function isQuotaError(msg: string): boolean {
  return msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
}

function isCapacityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("429") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("Timed out")
  );
}

function markModelCooldown(model: string, msg: string): void {
  const isDailyQuota = msg.includes("PerDay") || msg.includes("per day");
  const cooldownMs = isDailyQuota ? 60 * 60 * 1000 : 60 * 1000;
  modelCooldownUntil.set(model, Date.now() + cooldownMs);
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  maxAttempts = 2
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Do not retry daily/rate quota exhaustion on the same model; let caller route to fallback
      if (isQuotaError(msg)) {
        throw new Error(`[${label}] ${msg}`);
      }
      const isTransient =
        msg.includes("503") ||
        msg.includes("UNAVAILABLE") ||
        msg.includes("ECONNRESET") ||
        msg.includes("fetch failed");
      if (!isTransient || attempt === maxAttempts) {
        throw new Error(`[${label}] ${msg}`);
      }
      const delayMs = 400 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 200);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

export interface Citation {
  doc_id: string;
  section: string;
  quote: string;
}

export interface AskResponse {
  question: string;
  answered: boolean;
  answer: string;
  citations: Citation[];
}

export interface RetrievedChunk {
  chunk: PolicySection;
  cosineScore: number;
  lexicalScore: number;
  hybridScore: number;
}

interface IndexedChunk {
  chunk: PolicySection;
  embedding: number[];
}

interface CachePayload {
  model: string;
  corpusHash: string;
  entries: Array<{
    doc_id: string;
    section: string;
    embedding: number[];
  }>;
}

const EMBEDDING_MODEL = "gemini-embedding-2";
const GENERATION_MODEL = "gemini-4-hydrogen";
const FALLBACK_GENERATION_MODEL = "gemini-3.1-flash-lite";
const TOP_K = 8;
const CACHE_PATH = path.resolve(process.cwd(), ".rag-cache.json");

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "does",
  "for", "from", "get", "have", "how", "i", "if", "in", "is", "it", "many",
  "me", "much", "my", "need", "of", "on", "or", "per", "should", "so", "that",
  "the", "their", "them", "they", "this", "to", "what", "when", "where",
  "which", "who", "will", "with", "within", "work", "would", "you", "your",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function computeLexicalScore(queryTokens: string[], chunkText: string): number {
  if (queryTokens.length === 0) return 0;
  const chunkTokens = new Set(tokenize(chunkText));
  let hits = 0;
  for (const token of queryTokens) {
    if (chunkTokens.has(token)) {
      hits += 1;
    } else {
      // Partial stem match for simple plurals/suffixes (e.g., resign/resigns, approve/approval)
      for (const ct of chunkTokens) {
        if (
          token.length >= 4 &&
          ct.length >= 4 &&
          (ct.startsWith(token.slice(0, 4)) || token.startsWith(ct.slice(0, 4)))
        ) {
          hits += 0.6;
          break;
        }
      }
    }
  }
  return Math.min(1, hits / Math.max(1, Math.min(queryTokens.length, 6)));
}

export class PolicyRagEngine {
  private policies: PolicyDocument[] = [];
  private docMap: Map<string, PolicyDocument> = new Map();
  private index: IndexedChunk[] = [];
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  public getPolicies(): PolicyDocument[] {
    if (this.policies.length === 0) {
      this.policies = loadPolicies();
      this.docMap = new Map(this.policies.map((d) => [d.doc_id, d]));
    }
    return this.policies;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.buildIndex().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private computeCorpusHash(docs: PolicyDocument[]): string {
    const hash = crypto.createHash("sha256");
    for (const doc of docs) {
      hash.update(doc.doc_id);
      hash.update(doc.rawMarkdown);
    }
    return hash.digest("hex");
  }

  private async buildIndex(): Promise<void> {
    const docs = this.getPolicies();
    const allSections = docs.flatMap((d) => d.sections);
    const corpusHash = this.computeCorpusHash(docs);

    // Attempt to load pre-computed embeddings for exact corpus hash
    if (fs.existsSync(CACHE_PATH)) {
      try {
        const cached = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) as CachePayload;
        if (
          cached.model === EMBEDDING_MODEL &&
          cached.corpusHash === corpusHash &&
          cached.entries.length === allSections.length
        ) {
          const entryMap = new Map(
            cached.entries.map((e) => [`${e.doc_id}#${e.section}`, e.embedding])
          );
          const rebuilt: IndexedChunk[] = [];
          let allMatched = true;
          for (const sec of allSections) {
            const emb = entryMap.get(`${sec.doc_id}#${sec.section}`);
            if (!emb || emb.length === 0) {
              allMatched = false;
              break;
            }
            rebuilt.push({ chunk: sec, embedding: emb });
          }
          if (allMatched) {
            this.index = rebuilt;
            this.initialized = true;
            return;
          }
        }
      } catch {
        // Ignore corrupt cache and rebuild embeddings
      }
    }

    const ai = getGeminiClient();
    const concurrency = 4;
    const embeddings: number[][] = new Array(allSections.length);

    for (let i = 0; i < allSections.length; i += concurrency) {
      const slice = allSections.slice(i, i + concurrency);
      const results = await Promise.all(
        slice.map((sec) =>
          withRetry(`embed:${sec.doc_id}#${sec.section}`, async () => {
            const res = await ai.models.embedContent({
              model: EMBEDDING_MODEL,
              contents: sec.embeddingText,
            });
            const vec = res.embeddings?.[0]?.values;
            if (!vec || vec.length === 0) {
              throw new Error(`Missing embedding vector values for ${sec.doc_id}#${sec.section}`);
            }
            return vec;
          })
        )
      );
      for (let j = 0; j < results.length; j++) {
        embeddings[i + j] = results[j];
      }
    }

    this.index = allSections.map((chunk, idx) => ({
      chunk,
      embedding: embeddings[idx],
    }));
    this.initialized = true;

    try {
      const cachePayload: CachePayload = {
        model: EMBEDDING_MODEL,
        corpusHash,
        entries: this.index.map((item) => ({
          doc_id: item.chunk.doc_id,
          section: item.chunk.section,
          embedding: item.embedding,
        })),
      };
      fs.writeFileSync(CACHE_PATH, JSON.stringify(cachePayload), "utf-8");
    } catch {
      // Non-fatal if cache cannot be written
    }
  }

  public async retrieve(question: string, topK = TOP_K): Promise<RetrievedChunk[]> {
    const t0 = Date.now();
    await this.ensureInitialized();
    console.log(`[RAG] ensureInitialized took ${Date.now() - t0}ms (chunks=${this.index.length})`);
    const ai = getGeminiClient();

    const t1 = Date.now();
    const queryResult = await withRetry("embed:query", () =>
      ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: question,
      })
    );
    console.log(`[RAG] query embedContent took ${Date.now() - t1}ms`);

    const queryVec = queryResult.embeddings?.[0]?.values;
    if (!queryVec || queryVec.length === 0) {
      throw new Error("Failed to embed user question.");
    }

    const queryTokens = tokenize(question);

    const scored: RetrievedChunk[] = this.index.map((entry) => {
      const cosineScore = cosineSimilarity(queryVec, entry.embedding);
      const lexicalScore = computeLexicalScore(queryTokens, entry.chunk.embeddingText);
      const hybridScore = 0.82 * cosineScore + 0.18 * lexicalScore;
      return {
        chunk: entry.chunk,
        cosineScore,
        lexicalScore,
        hybridScore,
      };
    });

    scored.sort((a, b) => b.hybridScore - a.hybridScore);
    return scored.slice(0, topK);
  }

  public async ask(question: string): Promise<AskResponse> {
    const tStart = Date.now();
    const retrieved = await this.retrieve(question, TOP_K);
    console.log(`[RAG] retrieve finished in ${Date.now() - tStart}ms`);

    // Format retrieved sections cleanly with exact doc_id and section numbers
    const contextBlocks = retrieved
      .map((item, idx) => {
        const c = item.chunk;
        return [
          `[Passage ${idx + 1}]`,
          `doc_id: ${c.doc_id}`,
          `document_title: ${c.doc_title}`,
          `section: ${c.section}`,
          `section_title: ${c.section_title}`,
          `text:`,
          c.content,
        ].join("\n");
      })
      .join("\n\n---\n\n");

    const systemInstruction = [
      "You are the Kestrel Nova Ltd Company Policy Q&A Assistant.",
      "Your ONLY source of truth is the set of policy passages provided in the user prompt.",
      "",
      "STRICT GROUNDING & REFUSAL RULES:",
      "1. Answer the employee's question using ONLY facts explicitly stated in the provided policy passages.",
      "2. Do NOT guess, assume, extrapolate, or use outside general knowledge.",
      "3. If the provided passages do not contain the answer to the question, set answered=false, set answer to \"The policy documents do not contain information about this.\", and set citations to an empty array [].",
      "4. If the question asks two sub-questions and one part is NOT in the documents while another part is, clearly state what IS in the documents (with citations) and explicitly state that the documents do not cover the missing part — UNLESS the entire core topic is absent, in which case refuse with answered=false.",
      "5. For answered=true:",
      "   - Write a clear, concise, plain-language answer covering all parts of the question supported by the documents.",
      "   - When the employee provides specific numerical figures (such as costs, durations, or amounts), apply the exact policy thresholds and explicitly state both the policy rule and the resulting calculated amount or eligibility.",
      "   - Every factual claim in your answer MUST be supported by at least one citation.",
      "   - If your answer relies on multiple documents, cite EACH document used.",
      "   - Cite ONLY passages the answer actually relies on (do not cite unused passages).",
      "   - Each citation's quote MUST be copied WORD-FOR-WORD verbatim from the passage's text (you may copy a full bullet or sentence directly).",
    ].join("\n");

    const userPrompt = [
      `Employee question: ${question}`,
      "",
      "Retrieved Policy Passages:",
      "===",
      contextBlocks,
      "===",
      "",
      "Return JSON matching the schema.",
    ].join("\n");

    const ai = getGeminiClient();
    const generateWithModel = (
      model: string,
      thinkingLevel: ThinkingLevel | null,
      attempts = 1
    ) =>
      withRetry(
        `generate:${model}`,
        () =>
          ai.models.generateContent({
            model,
            contents: userPrompt,
            config: {
              systemInstruction,
              ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  answered: {
                    type: Type.BOOLEAN,
                    description: "True if the policy passages contain the answer; false otherwise.",
                  },
                  answer: {
                    type: Type.STRING,
                    description:
                      "Plain-language answer grounded strictly in the passages, or short refusal statement when answered is false.",
                  },
                  citations: {
                    type: Type.ARRAY,
                    description:
                      "Empty when answered is false. At least 1 verbatim citation when answered is true.",
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        doc_id: {
                          type: Type.STRING,
                          description: "Exact doc_id of the cited policy document (without .md).",
                        },
                        section: {
                          type: Type.STRING,
                          description: "Top-level section number string, e.g. '4'.",
                        },
                        quote: {
                          type: Type.STRING,
                          description: "Verbatim text copied word-for-word from that section.",
                        },
                      },
                      required: ["doc_id", "section", "quote"],
                    },
                  },
                },
                required: ["answered", "answer", "citations"],
              },
            },
          }),
        attempts
      );

    const candidates: Array<{
      model: string;
      thinkingLevel: ThinkingLevel | null;
      timeoutMs: number;
      attempts: number;
    }> = [
      { model: GENERATION_MODEL, thinkingLevel: ThinkingLevel.LOW, timeoutMs: 8000, attempts: 1 },
      { model: "gemini-3.5-flash-lite", thinkingLevel: null, timeoutMs: 15000, attempts: 2 },
      {
        model: FALLBACK_GENERATION_MODEL,
        thinkingLevel: ThinkingLevel.MINIMAL,
        timeoutMs: 15000,
        attempts: 2,
      },
    ];

    const now = Date.now();
    const activeCandidates = candidates.filter((c) => {
      const until = modelCooldownUntil.get(c.model) ?? 0;
      return until <= now;
    });
    const orderedCandidates =
      activeCandidates.length > 0 ? activeCandidates : candidates.slice(1);

    let response;
    let lastGenerationErr: unknown;

    for (const candidate of orderedCandidates) {
      try {
        response = await withTimeout(
          candidate.model,
          candidate.timeoutMs,
          generateWithModel(candidate.model, candidate.thinkingLevel, candidate.attempts)
        );
        break;
      } catch (err) {
        lastGenerationErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (isQuotaError(msg)) {
          markModelCooldown(candidate.model, msg);
        }
        if (!isCapacityError(err)) {
          throw err;
        }
      }
    }

    if (!response) {
      const lastMsg =
        lastGenerationErr instanceof Error
          ? lastGenerationErr.message
          : String(lastGenerationErr ?? "All generation models failed.");
      if (isQuotaError(lastMsg)) {
        throw new Error(
          "Gemini API quota exceeded for available free-tier models. Select or upgrade to a billing-enabled API key in Settings > Secrets."
        );
      }
      throw lastGenerationErr instanceof Error
        ? lastGenerationErr
        : new Error("Failed to generate policy answer.");
    }

    const rawText = (response.text ?? "").trim();
    if (!rawText) {
      throw new Error("Model returned an empty response.");
    }

    let parsed: {
      answered?: boolean;
      answer?: string;
      citations?: Array<{ doc_id?: string; section?: string; quote?: string }>;
    };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error("Model returned invalid JSON output.");
    }

    if (!parsed.answered) {
      return {
        question,
        answered: false,
        answer:
          parsed.answer?.trim() ||
          "The policy documents do not contain information about this.",
        citations: [],
      };
    }

    // Programmatically verify every citation against the actual markdown source files
    const verifiedCitations: Citation[] = [];
    const seen = new Set<string>();

    for (const cit of parsed.citations ?? []) {
      const docId = (cit.doc_id ?? "").trim().replace(/\.md$/, "");
      const section = (cit.section ?? "").trim();
      const quote = (cit.quote ?? "").trim();

      const doc = this.docMap.get(docId);
      if (!doc || !quote) continue;

      const check = verifyQuoteInDocument(doc, section, quote);
      if (check && check.valid) {
        const key = `${docId}#${check.matchedSection}#${check.verbatimQuote}`;
        if (!seen.has(key)) {
          seen.add(key);
          verifiedCitations.push({
            doc_id: docId,
            section: check.matchedSection,
            quote: check.verbatimQuote,
          });
        }
      }
    }

    // Never return answered=true with 0 verified citations (violates API_CONTRACT.md)
    if (verifiedCitations.length === 0) {
      return {
        question,
        answered: false,
        answer: "The policy documents do not contain information about this.",
        citations: [],
      };
    }

    return {
      question,
      answered: true,
      answer: (parsed.answer ?? "").trim(),
      citations: verifiedCitations,
    };
  }
}

export const ragEngine = new PolicyRagEngine();
