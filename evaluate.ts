import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { loadPolicies, normalizeForQuoteMatch } from "./src/server/policyLoader.ts";
import { type AskResponse, ragEngine } from "./src/server/ragEngine.ts";

interface TestQuestion {
  id: string;
  question: string;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function loadTestQuestions(csvPath: string): TestQuestion[] {
  const raw = fs.readFileSync(csvPath, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.slice(1).map((line) => {
    const [id, question] = parseCsvLine(line);
    return { id: id.trim(), question: question ?? "" };
  });
}

// Ground-truth expectations for the 15 benchmark questions in test_questions.csv
interface ExpectedCheck {
  shouldAnswer: boolean;
  expectedDocSections: string[];
  requiredAnyOfGroups: string[][];
}

const EXPECTATIONS: Record<string, ExpectedCheck> = {
  "1": {
    shouldAnswer: true,
    expectedDocSections: ["01_annual_leave_policy#3"],
    requiredAnyOfGroups: [["20", "twenty"]],
  },
  "2": {
    shouldAnswer: true,
    expectedDocSections: ["01_annual_leave_policy#5"],
    requiredAnyOfGroups: [["5", "five"], ["31 march", "march 31", "march 31st", "31st march"]],
  },
  "3": {
    shouldAnswer: true,
    expectedDocSections: ["02_sick_leave_policy#3"],
    requiredAnyOfGroups: [["2", "two"]],
  },
  "4": {
    shouldAnswer: true,
    expectedDocSections: ["03_remote_and_hybrid_work_policy#1"],
    requiredAnyOfGroups: [["tuesday"], ["thursday"]],
  },
  "5": {
    shouldAnswer: true,
    expectedDocSections: ["04_business_travel_policy#2"],
    requiredAnyOfGroups: [["21", "twenty-one"]],
  },
  "6": {
    shouldAnswer: true,
    expectedDocSections: ["05_expense_reimbursement_policy#2"],
    requiredAnyOfGroups: [["30", "thirty"]],
  },
  "7": {
    shouldAnswer: true,
    expectedDocSections: ["06_it_equipment_and_security_policy#2"],
    requiredAnyOfGroups: [["24"], ["it"]],
  },
  "8": {
    shouldAnswer: true,
    expectedDocSections: ["07_learning_and_development_policy#1"],
    requiredAnyOfGroups: [["400,000", "400000"]],
  },
  "9": {
    shouldAnswer: true,
    expectedDocSections: ["08_parental_leave_policy#2"],
    requiredAnyOfGroups: [["10", "ten"]],
  },
  "10": {
    shouldAnswer: true,
    expectedDocSections: ["09_code_of_conduct_gifts_policy#2"],
    requiredAnyOfGroups: [["15,000", "15000"], ["5", "five"]],
  },
  "11": {
    shouldAnswer: true,
    expectedDocSections: ["04_business_travel_policy#4", "05_expense_reimbursement_policy#3"],
    requiredAnyOfGroups: [["80,000", "80000"], ["line manager"], ["finance"]],
  },
  "12": {
    shouldAnswer: true,
    expectedDocSections: ["07_learning_and_development_policy#4", "01_annual_leave_policy#6"],
    requiredAnyOfGroups: [["150,000", "150000"], ["paid out", "paid"]],
  },
  "13": { shouldAnswer: false, expectedDocSections: [], requiredAnyOfGroups: [] },
  "14": { shouldAnswer: false, expectedDocSections: [], requiredAnyOfGroups: [] },
  "15": { shouldAnswer: false, expectedDocSections: [], requiredAnyOfGroups: [] },
};

async function queryAssistant(question: string, apiUrl?: string): Promise<AskResponse> {
  if (apiUrl) {
    const res = await fetch(`${apiUrl.replace(/\/$/, "")}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as AskResponse;
  }
  return ragEngine.ask(question);
}

async function main() {
  const apiUrl = process.env.API_URL;
  const csvPath = path.resolve(process.cwd(), "test_questions.csv");
  const outPath = path.resolve(process.cwd(), "results.csv");

  const policies = loadPolicies();
  const policyTextById = new Map(
    policies.map((p) => [p.doc_id, normalizeForQuoteMatch(p.rawMarkdown)])
  );

  const questions = loadTestQuestions(csvPath);
  console.log(
    `Running evaluation on ${questions.length} questions (${apiUrl ? `via ${apiUrl}` : "in-process RAG engine"})...\n`
  );

  const rows: string[][] = [
    ["id", "question", "answered", "answer", "citations", "outcome", "notes"],
  ];

  let correctCount = 0;
  let correctRefusalCount = 0;
  let failureCount = 0;

  for (const item of questions) {
    const start = Date.now();
    const result = await queryAssistant(item.question, apiUrl);
    const elapsedMs = Date.now() - start;

    // Verify API_CONTRACT.md quote rules
    let quoteValidationError = "";
    if (result.answered) {
      if (!result.citations || result.citations.length === 0) {
        quoteValidationError = "answered=true but citations array is empty";
      } else {
        for (const c of result.citations) {
          const docNorm = policyTextById.get(c.doc_id);
          const quoteNorm = normalizeForQuoteMatch(c.quote);
          if (!docNorm) {
            quoteValidationError = `Unknown doc_id: ${c.doc_id}`;
            break;
          }
          if (!docNorm.includes(quoteNorm)) {
            quoteValidationError = `Quote not found verbatim in ${c.doc_id}: ${c.quote}`;
            break;
          }
        }
      }
    } else if (result.citations.length !== 0) {
      quoteValidationError = "answered=false but citations array is non-empty";
    }

    const citationRefs = result.citations.map((c) => `${c.doc_id}#${c.section}`);
    const uniqueRefs = [...new Set(citationRefs)];
    const citationsCol = uniqueRefs.join(";");

    const exp = EXPECTATIONS[item.id];
    let outcome = "correct";
    let notes = "";

    if (quoteValidationError) {
      outcome = "incorrect";
      notes = `Contract violation: ${quoteValidationError}`;
    } else if (!exp.shouldAnswer) {
      if (!result.answered) {
        outcome = "correct_refusal";
        correctRefusalCount++;
      } else {
        outcome = "missed_refusal";
        notes = "Answered an out-of-scope question that is not covered by the policy documents.";
        failureCount++;
      }
    } else {
      if (!result.answered) {
        outcome = "wrong_refusal";
        notes = `Refused to answer despite policy evidence in ${exp.expectedDocSections.join(", ")}.`;
        failureCount++;
      } else {
        const lowerAnswer = result.answer.toLowerCase();
        const missingDocs = exp.expectedDocSections.filter((ref) => !uniqueRefs.includes(ref));
        const missingFacts = exp.requiredAnyOfGroups
          .filter((group) => !group.some((variant) => lowerAnswer.includes(variant)))
          .map((group) => group[0]);

        if (missingDocs.length === 0 && missingFacts.length === 0) {
          outcome = "correct";
          correctCount++;
        } else if (uniqueRefs.some((r) => exp.expectedDocSections.includes(r))) {
          outcome = "partially_correct";
          const reasons: string[] = [];
          if (missingDocs.length > 0) reasons.push(`missing citation(s): ${missingDocs.join(", ")}`);
          if (missingFacts.length > 0) reasons.push(`missing expected detail(s): ${missingFacts.join(", ")}`);
          notes = reasons.join("; ");
          failureCount++;
        } else {
          outcome = "incorrect";
          notes = `Expected ${exp.expectedDocSections.join(", ")}, got ${citationsCol || "none"}.`;
          failureCount++;
        }
      }
    }

    console.log(
      `[Q${item.id}] (${elapsedMs}ms) ${outcome.toUpperCase()} | answered=${result.answered} | citations=${citationsCol || "[]"}`
    );
    console.log(`  Q: ${item.question}`);
    console.log(`  A: ${result.answer}`);
    if (notes) console.log(`  Notes: ${notes}`);
    console.log("");

    rows.push([
      item.id,
      result.question,
      String(result.answered),
      result.answer,
      citationsCol,
      outcome,
      notes,
    ]);
  }

  const csvOutput = rows.map((row) => row.map(escapeCsvField).join(",")).join("\n") + "\n";
  fs.writeFileSync(outPath, csvOutput, "utf-8");

  console.log("=== Evaluation Summary ===");
  console.log(`Correct answers:  ${correctCount}`);
  console.log(`Correct refusals: ${correctRefusalCount}`);
  console.log(`Failures:         ${failureCount}`);
  console.log(`Results saved to: ${outPath}`);
}

main().catch((err) => {
  console.error("Evaluation failed:", err);
  process.exit(1);
});
