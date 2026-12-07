import fs from "node:fs";
import path from "node:path";

export interface PolicySection {
  doc_id: string;
  doc_title: string;
  section: string;
  section_title: string;
  content: string;
  embeddingText: string;
}

export interface PolicyDocument {
  doc_id: string;
  title: string;
  metadataLine: string;
  rawMarkdown: string;
  sections: PolicySection[];
}

export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/`/g, "")
    .replace(/^\s*#{1,6}\s*/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function loadPolicies(policiesDir = path.resolve(process.cwd(), "policies")): PolicyDocument[] {
  if (!fs.existsSync(policiesDir)) {
    throw new Error(`Policies directory not found: ${policiesDir}`);
  }

  const files = fs
    .readdirSync(policiesDir)
    .filter((f) => f.endsWith(".md"))
    .sort();

  if (files.length === 0) {
    throw new Error(`No markdown policy files found in ${policiesDir}`);
  }

  return files.map((file) => {
    const doc_id = file.replace(/\.md$/, "");
    const rawMarkdown = fs.readFileSync(path.join(policiesDir, file), "utf-8");
    const lines = rawMarkdown.split(/\r?\n/);

    let title = doc_id;
    let metadataLine = "";

    for (const line of lines) {
      const titleMatch = line.match(/^#\s+(.+)$/);
      if (titleMatch && title === doc_id) {
        title = titleMatch[1].trim();
        continue;
      }
      if (line.startsWith("**") && line.includes("Policy")) {
        metadataLine = line.replace(/\*\*/g, "").trim();
      }
    }

    const sections: PolicySection[] = [];
    let currentSectionNum: string | null = null;
    let currentSectionTitle = "";
    let currentLines: string[] = [];

    const flushSection = () => {
      if (currentSectionNum !== null) {
        const content = currentLines.join("\n").trim();
        sections.push({
          doc_id,
          doc_title: title,
          section: currentSectionNum,
          section_title: currentSectionTitle,
          content,
          embeddingText: `${title} (${doc_id}) — Section ${currentSectionNum}: ${currentSectionTitle}\n${content}`,
        });
      }
    };

    for (const line of lines) {
      const headingMatch = line.match(/^##\s+(\d+)\.\s+(.+)$/);
      if (headingMatch) {
        flushSection();
        currentSectionNum = headingMatch[1].trim();
        currentSectionTitle = headingMatch[2].trim();
        currentLines = [];
      } else if (currentSectionNum !== null) {
        currentLines.push(line);
      }
    }
    flushSection();

    return {
      doc_id,
      title,
      metadataLine,
      rawMarkdown,
      sections,
    };
  });
}

/**
 * Verifies that a quote appears word-for-word in the document (or specific section)
 * ignoring markdown symbols (**, #, -) and extra whitespace as specified in API_CONTRACT.md.
 * Returns the verbatim slice from the source file when found, or null if not found.
 */
export function verifyQuoteInDocument(
  doc: PolicyDocument,
  sectionNum: string,
  candidateQuote: string
): { valid: boolean; matchedSection: string; verbatimQuote: string } | null {
  const cleanedCandidate = normalizeForQuoteMatch(candidateQuote);
  if (!cleanedCandidate || cleanedCandidate.length < 4) {
    return null;
  }

  // Prefer the claimed section first, then fallback to other sections in the same doc
  const orderedSections = [
    ...doc.sections.filter((s) => s.section === sectionNum),
    ...doc.sections.filter((s) => s.section !== sectionNum),
  ];

  for (const sec of orderedSections) {
    const rawLines = sec.content.split(/\r?\n/).filter((l) => l.trim().length > 0);

    // 1. Direct normalized substring check against full section content
    const normalizedSection = normalizeForQuoteMatch(sec.content);
    if (normalizedSection.includes(cleanedCandidate)) {
      // Try to extract the exact raw line(s) from the source section if possible
      for (const line of rawLines) {
        if (normalizeForQuoteMatch(line).includes(cleanedCandidate)) {
          // If candidate matches the full line (minus bullet/bold), return the clean raw line
          const strippedLine = line.replace(/^\s*[-*+]\s+/, "").trim();
          return {
            valid: true,
            matchedSection: sec.section,
            verbatimQuote: strippedLine,
          };
        }
      }
      // Multi-line match within the section: return candidate as normalized-verified,
      // or join the matching contiguous lines
      const matchingLines: string[] = [];
      for (let i = 0; i < rawLines.length; i++) {
        let combined = "";
        for (let j = i; j < rawLines.length; j++) {
          combined = normalizeForQuoteMatch(rawLines.slice(i, j + 1).join("\n"));
          if (combined.includes(cleanedCandidate)) {
            matchingLines.push(...rawLines.slice(i, j + 1));
            return {
              valid: true,
              matchedSection: sec.section,
              verbatimQuote: matchingLines.map((l) => l.replace(/^\s*[-*+]\s+/, "").trim()).join(" "),
            };
          }
        }
      }
      return {
        valid: true,
        matchedSection: sec.section,
        verbatimQuote: candidateQuote.trim(),
      };
    }

    // 2. Case-insensitive fallback (maps back to verbatim source text!)
    const lowerSec = normalizedSection.toLowerCase();
    const lowerCand = cleanedCandidate.toLowerCase();
    if (lowerSec.includes(lowerCand)) {
      for (const line of rawLines) {
        if (normalizeForQuoteMatch(line).toLowerCase().includes(lowerCand)) {
          return {
            valid: true,
            matchedSection: sec.section,
            verbatimQuote: line.replace(/^\s*[-*+]\s+/, "").trim(),
          };
        }
      }
    }
  }

  return null;
}
