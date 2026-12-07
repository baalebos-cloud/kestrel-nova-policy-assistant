# Kestrel Nova Ltd — Company Policy Q&A Assistant (RAG with Citations)

A Retrieval-Augmented Generation (RAG) service and inspection interface that answers employee questions strictly from the 10 Kestrel Nova Ltd policy documents (`policies/*.md`), returning verbatim section-level citations or refusing when the documents do not contain the answer.

---

## Setup & Running the Service

### 1. Prerequisites
- Node.js `>= 20` (tested on `v22.23.5`)
- A Gemini API key set in `GEMINI_API_KEY`

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment
Copy `.env.example` to `.env` and set your API key:
```bash
cp .env.example .env
# Edit .env and set GEMINI_API_KEY="your_key_here"
```
By default, `npm start` listens on **port 8000** (configurable via `PORT`).

### 4. Start the Service
```bash
npm start
```
Verify the health endpoint:
```bash
curl http://localhost:8000/health
# {"status":"ok"}
```

Ask a question:
```bash
curl -X POST http://localhost:8000/ask \
  -H "Content-Type: application/json" \
  -d '{"question": "How much paternity leave do I get?"}'
```

### 5. Run the 15-Question Evaluation
With the server running (or standalone using `GEMINI_API_KEY` in `.env`):
```bash
# Against a running server:
API_URL=http://localhost:8000 npm run evaluate

# Or directly in-process:
npm run evaluate
```
This runs all 15 questions from `test_questions.csv`, validates every returned quote verbatim against `policies/*.md`, and writes `results.csv`.

---

## Models Used

- **Embedding model:** `gemini-embedding-2` (via `@google/genai` `ai.models.embedContent`)
- **Generation model:** `gemini-4-hydrogen` (structured JSON output via `responseSchema` with `ThinkingLevel.LOW`), with automatic fallback to `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite` if the primary model returns a transient `503 UNAVAILABLE` / capacity error or exceeds an 8-second response window.

---

## Design Choices & Rationale

### 1. Document Splitting (Section-Aware Markdown Chunking)
Rather than fixed-character or sliding-window chunking—which frequently splits headings from bullet lists or blurs section numbers—each Markdown policy file is parsed at top-level `## <N>. <Title>` headings (`src/server/policyLoader.ts`).
- Across the 10 policy files, this yields **47 semantically coherent section chunks**.
- Each chunk stores `doc_id` (filename without `.md`), `doc_title`, exact `section` number (`"1"`, `"2"`, etc.), `section_title`, and verbatim `content`.
- For embedding, each chunk is prefixed with its document title and section heading (`${doc_title} (${doc_id}) — Section ${section}: ${section_title}\n${content}`) so short sections retain full policy context.

### 2. Embedding & In-Memory Vector Store
- On startup, all 47 section chunks are embedded with `gemini-embedding-2` and stored in an in-memory vector index (`src/server/ragEngine.ts`).
- Embeddings are cached locally in `.rag-cache.json` (gitignored) keyed by a SHA-256 hash of all `policies/*.md` files and the embedding model name, ensuring instant restarts while automatically invalidating if any policy document changes.

### 3. Retrieval Strategy (`topK = 8`, Hybrid Scoring)
- Each incoming question is embedded with `gemini-embedding-2` and scored against all chunks using a hybrid score:
  $$\text{score} = 0.82 \times \text{cosine\_similarity} + 0.18 \times \text{lexical\_overlap}$$
- **Why hybrid + `topK = 8`:** Multi-part questions (such as Q11 combining *Business Travel* hotel limits with *Expense Reimbursement* approval thresholds, and Q12 combining *Learning & Development* certification repayment with *Annual Leave* payout on exit) require retrieving relevant sections from multiple distinct policies simultaneously. Retrieving 8 chunks (~17% of the 47-section corpus) with a mild lexical overlap signal ensures secondary clauses (e.g., `"unused annual leave"`, `"approve"`, `"NGN 50,000"`) surface reliably alongside the primary topic without flooding the context window.

### 4. Grounding, Refusal & Verbatim Citation Verification
Refusal and citation accuracy are enforced across three layers:
1. **Prompt & Schema Constraint:** `POST /ask` uses structured JSON (`responseSchema`) and instructs the model to rely exclusively on the retrieved passages, set `answered: false` and `citations: []` when the passages do not contain the answer, and copy `quote` strings word-for-word.
2. **Programmatic Quote Verification (`verifyQuoteInDocument`):** Before returning a `200` response, every citation is checked against the actual Markdown source file on disk (ignoring `**`, `#`, `-`, and extra whitespace per `API_CONTRACT.md`) and snapped to the exact verbatim line(s) from the matched section.
3. **Fail-Safe Grounding Gate:** If `answered` is `true` but zero citations pass verbatim verification against `policies/*.md`, the service refuses (`answered: false`, `citations: []`) rather than returning an ungrounded or fabricated citation. Internal provider/validation errors return HTTP `422` / `400` / `500` rather than `200` with `answered: false`.

---

## Known Limitations & Observations

1. **Transient Upstream 503 Capacity Spikes:** During initial testing, `gemini-4-hydrogen` intermittently returned `503 UNAVAILABLE` after several seconds under high demand. Adding an 8-second timeout race with fallback to `gemini-3.5-flash-lite` kept all 15 test requests completing in 0.9s–8.0s (well within the 60s SLA).
2. **Corpus Scaling & `topK = 8`:** With 10 policy documents (47 sections), `topK = 8` fits comfortably in a single prompt with high recall. If the corpus grew to hundreds of policies, a two-stage pipeline (query decomposition for multi-part questions + cross-encoder reranking) would be needed to avoid crowding out secondary sub-questions.
3. **Numerical Calculation Precision:** On initial evaluation, Q12 returned `"repay 50% of the cost"` without explicitly computing `"NGN 150,000"` (`50%` of `NGN 300,000`). Refining the system instruction to explicitly compute and state both the policy rule and resulting amount when concrete user numbers are provided resolved this cleanly without hardcoding examples.
4. **Partial Out-of-Scope Compound Questions:** If a user asks a two-part question where one clause is in the policies and the other is out of scope, the binary `answered` boolean in `API_CONTRACT.md` forces a choice between answering what is covered (while noting the gap) or refusing the whole query.

---

## Evaluation Summary (`results.csv`)

All 15 questions in `test_questions.csv` were evaluated end-to-end against `POST /ask`:

- **Correct answers:** `12` (Questions 1–12, including multi-document synthesis on Q11 and Q12, with 100% verbatim-verified citations)
- **Correct refusals:** `3` (Questions 13–15: pension contribution, dog in office, employee stock option vesting)
- **Failures:** `0`
