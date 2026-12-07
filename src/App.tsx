import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  FileText,
  Loader2,
  Play,
  Search,
  Send,
  ShieldAlert,
} from "lucide-react";

interface PolicySection {
  doc_id: string;
  doc_title: string;
  section: string;
  section_title: string;
  content: string;
}

interface PolicyDocument {
  doc_id: string;
  title: string;
  metadataLine: string;
  rawMarkdown: string;
  sections: PolicySection[];
}

interface Citation {
  doc_id: string;
  section: string;
  quote: string;
}

interface AskResponse {
  question: string;
  answered: boolean;
  answer: string;
  citations: Citation[];
}

interface EvalRow {
  id: string;
  question: string;
  answered: boolean | null;
  answer: string;
  citations: string;
  outcome: string;
  notes: string;
  rawResponse?: AskResponse;
}

type ActiveTab = "ask" | "evaluate" | "library";

const SAMPLE_QUESTIONS = [
  "How many days of annual leave do I get after my probation ends?",
  "I stayed in a hotel costing NGN 70,000 per night on a domestic work trip. Is that within the limit, and who needs to approve my claim?",
  "The company paid NGN 300,000 for my certification. If I resign 8 months after finishing it, what do I owe, and what happens to my unused annual leave?",
  "Can I bring my dog to the office?",
];

const EXPECTED_EVAL_RULES: Record<
  string,
  { shouldAnswer: boolean; expectedRefs: string[]; requiredAnyOfGroups: string[][] }
> = {
  "1": { shouldAnswer: true, expectedRefs: ["01_annual_leave_policy#3"], requiredAnyOfGroups: [["20", "twenty"]] },
  "2": {
    shouldAnswer: true,
    expectedRefs: ["01_annual_leave_policy#5"],
    requiredAnyOfGroups: [["5", "five"], ["31 march", "march 31", "march 31st", "31st march"]],
  },
  "3": { shouldAnswer: true, expectedRefs: ["02_sick_leave_policy#3"], requiredAnyOfGroups: [["2", "two"]] },
  "4": {
    shouldAnswer: true,
    expectedRefs: ["03_remote_and_hybrid_work_policy#1"],
    requiredAnyOfGroups: [["tuesday"], ["thursday"]],
  },
  "5": { shouldAnswer: true, expectedRefs: ["04_business_travel_policy#2"], requiredAnyOfGroups: [["21", "twenty-one"]] },
  "6": { shouldAnswer: true, expectedRefs: ["05_expense_reimbursement_policy#2"], requiredAnyOfGroups: [["30", "thirty"]] },
  "7": { shouldAnswer: true, expectedRefs: ["06_it_equipment_and_security_policy#2"], requiredAnyOfGroups: [["24"]] },
  "8": { shouldAnswer: true, expectedRefs: ["07_learning_and_development_policy#1"], requiredAnyOfGroups: [["400,000", "400000"]] },
  "9": { shouldAnswer: true, expectedRefs: ["08_parental_leave_policy#2"], requiredAnyOfGroups: [["10", "ten"]] },
  "10": {
    shouldAnswer: true,
    expectedRefs: ["09_code_of_conduct_gifts_policy#2"],
    requiredAnyOfGroups: [["15,000", "15000"], ["5", "five"]],
  },
  "11": {
    shouldAnswer: true,
    expectedRefs: ["04_business_travel_policy#4", "05_expense_reimbursement_policy#3"],
    requiredAnyOfGroups: [["80,000", "80000"], ["line manager"], ["finance"]],
  },
  "12": {
    shouldAnswer: true,
    expectedRefs: ["07_learning_and_development_policy#4", "01_annual_leave_policy#6"],
    requiredAnyOfGroups: [["150,000", "150000"], ["paid out", "paid"]],
  },
  "13": { shouldAnswer: false, expectedRefs: [], requiredAnyOfGroups: [] },
  "14": { shouldAnswer: false, expectedRefs: [], requiredAnyOfGroups: [] },
  "15": { shouldAnswer: false, expectedRefs: [], requiredAnyOfGroups: [] },
};

function renderFormattedLine(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-semibold text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("ask");
  const [policies, setPolicies] = useState<PolicyDocument[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [highlightedSection, setHighlightedSection] = useState<string>("");
  const [corpusFilter, setCorpusFilter] = useState<string>("");

  // Ask tab state
  const [questionInput, setQuestionInput] = useState<string>("");
  const [askLoading, setAskLoading] = useState<boolean>(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [currentResponse, setCurrentResponse] = useState<AskResponse | null>(null);
  const [showJson, setShowJson] = useState<boolean>(false);
  const [history, setHistory] = useState<AskResponse[]>([]);

  // Evaluation tab state
  const [evalRows, setEvalRows] = useState<EvalRow[]>([]);
  const [evalRunning, setEvalRunning] = useState<boolean>(false);
  const [evalProgress, setEvalProgress] = useState<number>(0);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [expandedEvalId, setExpandedEvalId] = useState<string | null>(null);

  useEffect(() => {
    async function loadInitialData() {
      try {
        const [polRes, suiteRes] = await Promise.all([
          fetch("/api/policies"),
          fetch("/api/test-suite"),
        ]);

        if (polRes.ok) {
          const polData = (await polRes.json()) as { policies: PolicyDocument[] };
          setPolicies(polData.policies);
          if (polData.policies.length > 0) {
            setSelectedDocId(polData.policies[0].doc_id);
          }
        }

        if (suiteRes.ok) {
          const suiteData = (await suiteRes.json()) as {
            questions: Array<{ id: string; question: string }>;
            results: EvalRow[];
          };

          if (suiteData.results && suiteData.results.length > 0) {
            setEvalRows(suiteData.results);
          } else {
            setEvalRows(
              suiteData.questions.map((q) => ({
                id: q.id,
                question: q.question,
                answered: null,
                answer: "",
                citations: "",
                outcome: "pending",
                notes: "",
              }))
            );
          }
        }
      } catch {
        // Initial load errors handled gracefully by empty states
      }
    }
    loadInitialData();
  }, []);

  const filteredPolicies = useMemo(() => {
    const q = corpusFilter.trim().toLowerCase();
    if (!q) return policies;
    return policies.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.doc_id.toLowerCase().includes(q) ||
        p.metadataLine.toLowerCase().includes(q)
    );
  }, [policies, corpusFilter]);

  const activePolicy = useMemo(
    () => policies.find((p) => p.doc_id === selectedDocId) ?? policies[0] ?? null,
    [policies, selectedDocId]
  );

  const evalSummary = useMemo(() => {
    const total = evalRows.length;
    const completed = evalRows.filter((r) => r.outcome !== "pending" && r.outcome !== "running");
    const correct = completed.filter((r) => r.outcome === "correct").length;
    const correctRefusals = completed.filter((r) => r.outcome === "correct_refusal").length;
    const failures = completed.filter(
      (r) =>
        r.outcome !== "correct" &&
        r.outcome !== "correct_refusal" &&
        r.outcome !== "pending" &&
        r.outcome !== "running"
    ).length;
    return { total, completed: completed.length, correct, correctRefusals, failures };
  }, [evalRows]);

  async function submitQuestion(textToAsk?: string) {
    const q = (textToAsk ?? questionInput).trim();
    if (!q || askLoading) return;

    if (textToAsk !== undefined) {
      setQuestionInput(textToAsk);
    }

    setAskLoading(true);
    setAskError(null);

    try {
      const res = await fetch("/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });

      const data = await res.json();
      if (!res.ok) {
        setAskError(data?.error || `Request failed with status ${res.status}`);
        return;
      }

      const typed = data as AskResponse;
      setCurrentResponse(typed);
      setHistory((prev) => [typed, ...prev.filter((item) => item.question !== typed.question)].slice(0, 8));
    } catch (err) {
      setAskError(err instanceof Error ? err.message : "Network error while querying /ask.");
    } finally {
      setAskLoading(false);
    }
  }

  function openPolicyCitation(docId: string, section: string) {
    setSelectedDocId(docId);
    setHighlightedSection(section);
    setActiveTab("library");
  }

  async function runLiveEvaluation() {
    if (evalRunning || evalRows.length === 0) return;

    setActiveTab("evaluate");
    setEvalRunning(true);
    setEvalError(null);
    setEvalProgress(0);

    const updatedRows: EvalRow[] = evalRows.map((r) => ({
      ...r,
      outcome: "pending",
      answered: null,
      answer: "",
      citations: "",
      notes: "",
    }));
    setEvalRows([...updatedRows]);

    for (let i = 0; i < updatedRows.length; i++) {
      const row = updatedRows[i];
      updatedRows[i] = { ...row, outcome: "running" };
      setEvalRows([...updatedRows]);

      try {
        const res = await fetch("/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: row.question }),
        });

        const payload = await res.json();
        if (!res.ok) {
          updatedRows[i] = {
            ...row,
            answered: false,
            answer: "",
            citations: "",
            outcome: "incorrect",
            notes: payload?.error || `HTTP ${res.status}`,
          };
        } else {
          const askRes = payload as AskResponse;
          const uniqueRefs = [...new Set(askRes.citations.map((c) => `${c.doc_id}#${c.section}`))];
          const citStr = uniqueRefs.join(";");
          const exp = EXPECTED_EVAL_RULES[row.id];

          let outcome = "correct";
          let notes = "";

          if (!exp) {
            outcome = askRes.answered ? "correct" : "correct_refusal";
          } else if (!exp.shouldAnswer) {
            if (!askRes.answered && askRes.citations.length === 0) {
              outcome = "correct_refusal";
            } else {
              outcome = "missed_refusal";
              notes = "Answered an out-of-scope question not covered by the policies.";
            }
          } else if (!askRes.answered) {
            outcome = "wrong_refusal";
            notes = `Refused despite evidence in ${exp.expectedRefs.join(", ")}.`;
          } else {
            const lowerAns = askRes.answer.toLowerCase();
            const missingRefs = exp.expectedRefs.filter((r) => !uniqueRefs.includes(r));
            const missingFacts = exp.requiredAnyOfGroups
              .filter((group) => !group.some((variant) => lowerAns.includes(variant)))
              .map((group) => group[0]);

            if (missingRefs.length === 0 && missingFacts.length === 0) {
              outcome = "correct";
            } else if (uniqueRefs.some((r) => exp.expectedRefs.includes(r))) {
              outcome = "partially_correct";
              const parts: string[] = [];
              if (missingRefs.length > 0) parts.push(`missing citation(s): ${missingRefs.join(", ")}`);
              if (missingFacts.length > 0) parts.push(`missing detail(s): ${missingFacts.join(", ")}`);
              notes = parts.join("; ");
            } else {
              outcome = "incorrect";
              notes = `Expected ${exp.expectedRefs.join(", ")}, got ${citStr || "none"}.`;
            }
          }

          updatedRows[i] = {
            ...row,
            answered: askRes.answered,
            answer: askRes.answer,
            citations: citStr,
            outcome,
            notes,
            rawResponse: askRes,
          };
        }
      } catch (err) {
        updatedRows[i] = {
          ...row,
          answered: false,
          answer: "",
          citations: "",
          outcome: "incorrect",
          notes: err instanceof Error ? err.message : "Network error",
        };
        setEvalError("One or more evaluation requests encountered an error.");
      }

      setEvalRows([...updatedRows]);
      setEvalProgress(i + 1);
    }

    setEvalRunning(false);
  }

  function downloadResultsCsv() {
    const header = ["id", "question", "answered", "answer", "citations", "outcome", "notes"];
    const lines = [
      header.join(","),
      ...evalRows.map((r) =>
        [
          r.id,
          r.question,
          r.answered === null ? "" : String(r.answered),
          r.answer,
          r.citations,
          r.outcome,
          r.notes,
        ]
          .map(escapeCsvCell)
          .join(",")
      ),
    ];
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", "results.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top Bar — 3-zone contract */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200 px-6 h-16 flex items-center justify-between gap-8">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab("ask");
          }}
          className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          Kestrel Nova Policies
        </a>

        <nav className="flex items-center gap-6 text-sm font-medium" aria-label="Primary navigation">
          <button
            type="button"
            onClick={() => setActiveTab("ask")}
            className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === "ask"
                ? "border-teal-700 text-slate-900 font-semibold"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            Ask Assistant
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("evaluate")}
            className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === "evaluate"
                ? "border-teal-700 text-slate-900 font-semibold"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            Evaluation Suite
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("library")}
            className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === "library"
                ? "border-teal-700 text-slate-900 font-semibold"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            Policy Library
          </button>
        </nav>

        <div className="shrink-0">
          <button
            type="button"
            onClick={runLiveEvaluation}
            disabled={evalRunning}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {evalRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{evalRunning ? `Running (${evalProgress}/${evalRows.length})` : "Run 15-Question Eval"}</span>
          </button>
        </div>
      </header>

      {/* Main Workspace: Sidebar + Content Viewport */}
      <div className="flex-1 max-w-[1440px] w-full mx-auto flex flex-col lg:flex-row">
        {/* Left Sidebar: 10 Policy Documents */}
        <aside className="w-full lg:w-[280px] shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 p-5 flex flex-col gap-4">
          <div>
            <h2 className="text-xs font-semibold text-slate-500 tracking-wide">
              Policy Corpus ({policies.length} Documents)
            </h2>
            <div className="relative mt-2.5">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={corpusFilter}
                onChange={(e) => setCorpusFilter(e.target.value)}
                placeholder="Filter policies..."
                aria-label="Filter policy documents"
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
              />
            </div>
          </div>

          <ul className="flex flex-col divide-y divide-slate-100 -mx-2">
            {filteredPolicies.map((doc) => {
              const isSelected = activeTab === "library" && selectedDocId === doc.doc_id;
              return (
                <li key={doc.doc_id}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDocId(doc.doc_id);
                      setHighlightedSection("");
                      setActiveTab("library");
                    }}
                    className={`w-full text-left px-3 py-2.5 rounded-md transition-colors cursor-pointer ${
                      isSelected ? "bg-slate-100 text-slate-900" : "hover:bg-slate-50 text-slate-700"
                    }`}
                  >
                    <div className="text-sm font-medium text-slate-900 leading-snug">
                      {doc.title}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500 font-mono tabular-nums truncate">
                      {doc.doc_id} · {doc.sections.length} sec
                    </div>
                  </button>
                </li>
              );
            })}
            {filteredPolicies.length === 0 && (
              <li className="px-3 py-4 text-xs text-slate-500">
                No policies match "{corpusFilter}".
              </li>
            )}
          </ul>
        </aside>

        {/* Main Content Viewport */}
        <main className="flex-1 p-6 lg:p-8 min-w-0">
          {activeTab === "ask" && (
            <div className="max-w-4xl space-y-6">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900">
                  Company Policy Q&A Assistant
                </h1>
                <p className="mt-1.5 text-sm text-slate-600 leading-relaxed max-w-2xl">
                  Ask an employee policy question. Answers are strictly grounded in the 10 Kestrel
                  Nova Ltd policy documents with exact verbatim citations, or refused when the
                  documents do not cover the topic.
                </p>
              </div>

              {/* Question Form */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitQuestion();
                }}
                className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
              >
                <div className="flex items-center justify-between">
                  <label htmlFor="policy-question" className="text-sm font-semibold text-slate-900">
                    Employee Question
                  </label>
                  <span className="text-xs font-mono tabular-nums text-slate-500">
                    {questionInput.length} / 1000
                  </span>
                </div>

                <textarea
                  id="policy-question"
                  rows={3}
                  maxLength={1000}
                  value={questionInput}
                  onChange={(e) => setQuestionInput(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      submitQuestion();
                    }
                  }}
                  placeholder="e.g., How many unused leave days can I carry over into next year, and when do I have to use them?"
                  className="w-full px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700 resize-y"
                />

                <div className="flex flex-wrap items-center justify-between gap-4">
                  <span className="text-xs text-slate-500">
                    Endpoint: <code className="font-mono text-slate-700">POST /ask</code>
                  </span>

                  <div className="flex items-center gap-3">
                    {questionInput.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setQuestionInput("");
                          setAskError(null);
                        }}
                        className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={askLoading || questionInput.trim().length === 0}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {askLoading ? (
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Send className="w-4 h-4" aria-hidden="true" />
                      )}
                      <span>{askLoading ? "Searching Policies..." : "Ask Policy Assistant"}</span>
                    </button>
                  </div>
                </div>
              </form>

              {/* Sample Questions */}
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-500">
                  Sample Benchmark Questions
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {SAMPLE_QUESTIONS.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => submitQuestion(sample)}
                      disabled={askLoading}
                      className="text-left px-3.5 py-2.5 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50/70 rounded-lg text-xs text-slate-700 leading-relaxed transition-colors cursor-pointer"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>

              {/* Error State */}
              {askError && (
                <div
                  role="alert"
                  className="bg-white border border-red-300 rounded-xl p-4 flex items-start gap-3 text-sm text-red-800"
                >
                  <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                  <div>
                    <div className="font-semibold">Request Error</div>
                    <p className="mt-0.5 text-red-700">{askError}</p>
                  </div>
                </div>
              )}

              {/* Loading Skeleton */}
              {askLoading && (
                <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 animate-pulse">
                  <div className="h-4 w-44 bg-slate-200 rounded" />
                  <div className="space-y-2">
                    <div className="h-4 w-full bg-slate-100 rounded" />
                    <div className="h-4 w-5/6 bg-slate-100 rounded" />
                  </div>
                  <div className="h-16 w-full bg-slate-50 border border-slate-100 rounded-lg" />
                </div>
              )}

              {/* Answer Display */}
              {!askLoading && currentResponse && (
                <section
                  aria-label="Assistant response"
                  className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-100">
                    <div className="flex items-center gap-2.5">
                      {currentResponse.answered ? (
                        <>
                          <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" aria-hidden="true" />
                          <span className="text-sm font-semibold text-emerald-800">
                            Answered from Policy Documents
                          </span>
                        </>
                      ) : (
                        <>
                          <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0" aria-hidden="true" />
                          <span className="text-sm font-semibold text-amber-800">
                            Refused — Not Covered in Policy Documents
                          </span>
                        </>
                      )}
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        {currentResponse.citations.length} citation
                        {currentResponse.citations.length === 1 ? "" : "s"}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => setShowJson((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/70 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{showJson ? "Formatted View" : "View API JSON"}</span>
                    </button>
                  </div>

                  {showJson ? (
                    <pre className="p-4 bg-slate-900 text-slate-100 rounded-lg text-xs font-mono overflow-x-auto leading-relaxed">
                      {JSON.stringify(currentResponse, null, 2)}
                    </pre>
                  ) : (
                    <>
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-slate-500">
                          Question
                        </div>
                        <p className="text-sm font-medium text-slate-900">
                          {currentResponse.question}
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-slate-500">
                          Answer
                        </div>
                        <p className="text-[15px] text-slate-800 leading-relaxed max-w-3xl">
                          {currentResponse.answer}
                        </p>
                      </div>

                      {currentResponse.citations.length > 0 && (
                        <div className="pt-2 space-y-3">
                          <div className="text-xs font-semibold text-slate-500">
                            Verbatim Policy Citations
                          </div>
                          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
                            {currentResponse.citations.map((cit, idx) => (
                              <div key={`${cit.doc_id}-${cit.section}-${idx}`} className="p-4 bg-slate-50/60 space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="text-xs font-mono text-slate-700">
                                    {cit.doc_id} · Section {cit.section}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => openPolicyCitation(cit.doc_id, cit.section)}
                                    className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                                  >
                                    <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />
                                    <span>Inspect Document</span>
                                  </button>
                                </div>
                                <blockquote className="text-sm text-slate-700 leading-relaxed">
                                  "{renderFormattedLine(cit.quote)}"
                                </blockquote>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>
              )}

              {/* Recent Session Queries */}
              {history.length > 1 && (
                <div className="pt-2 space-y-2.5">
                  <div className="text-xs font-semibold text-slate-500">
                    Recent Questions This Session
                  </div>
                  <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
                    {history.slice(1).map((item) => (
                      <button
                        key={item.question}
                        type="button"
                        onClick={() => {
                          setQuestionInput(item.question);
                          setCurrentResponse(item);
                        }}
                        className="w-full text-left px-4 py-3 hover:bg-slate-50 flex items-center justify-between gap-4 transition-colors cursor-pointer"
                      >
                        <span className="text-sm text-slate-800 truncate">{item.question}</span>
                        <span className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
                          {item.answered
                            ? `${item.citations.length} cit`
                            : "refused"}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "evaluate" && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-bold tracking-tight text-slate-900">
                    15-Question Benchmark Evaluation
                  </h1>
                  <p className="mt-1 text-sm text-slate-600">
                    Executes every question from <code className="font-mono text-slate-800">test_questions.csv</code> against{" "}
                    <code className="font-mono text-slate-800">POST /ask</code> and validates verbatim citations.
                  </p>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={downloadResultsCsv}
                    disabled={evalSummary.completed === 0}
                    className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Export results.csv</span>
                  </button>
                  <button
                    type="button"
                    onClick={runLiveEvaluation}
                    disabled={evalRunning}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {evalRunning ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>{evalRunning ? `Evaluating ${evalProgress} / ${evalRows.length}` : "Run Live Evaluation"}</span>
                  </button>
                </div>
              </div>

              {evalError && (
                <div role="alert" className="bg-white border border-red-300 rounded-lg p-3.5 text-sm text-red-800 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />
                  <span>{evalError}</span>
                </div>
              )}

              {/* Summary Strip */}
              <div className="grid grid-cols-2 md:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y md:divide-y-0 md:divide-x divide-slate-200">
                <div className="p-4">
                  <div className="text-xs text-slate-500">Total Questions</div>
                  <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900">
                    {evalSummary.total}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-slate-500">Correct Answers</div>
                  <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700">
                    {evalSummary.correct}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-slate-500">Correct Refusals</div>
                  <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900">
                    {evalSummary.correctRefusals}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-slate-500">Failures</div>
                  <div
                    className={`mt-1 text-2xl font-bold font-mono tabular-nums ${
                      evalSummary.failures > 0 ? "text-red-700" : "text-slate-900"
                    }`}
                  >
                    {evalSummary.failures}
                  </div>
                </div>
              </div>

              {/* Evaluation Data Table */}
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                        <th className="py-3 px-4 w-12">ID</th>
                        <th className="py-3 px-4">Question</th>
                        <th className="py-3 px-4 w-24">Answered</th>
                        <th className="py-3 px-4 w-64">Citations</th>
                        <th className="py-3 px-4 w-36">Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {evalRows.map((row) => {
                        const isExpanded = expandedEvalId === row.id;
                        return (
                          <React.Fragment key={row.id}>
                            <tr
                              onClick={() => setExpandedEvalId(isExpanded ? null : row.id)}
                              className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                            >
                              <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-500 align-top">
                                {row.id}
                              </td>
                              <td className="py-3 px-4 text-slate-900 align-top">
                                <div className="flex items-start gap-2">
                                  {isExpanded ? (
                                    <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" aria-hidden="true" />
                                  ) : (
                                    <ChevronRight className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" aria-hidden="true" />
                                  )}
                                  <span>{row.question}</span>
                                </div>
                              </td>
                              <td className="py-3 px-4 font-mono text-xs text-slate-600 align-top">
                                {row.answered === null ? "—" : String(row.answered)}
                              </td>
                              <td className="py-3 px-4 font-mono text-xs text-slate-600 align-top">
                                {row.citations ? (
                                  <div className="space-y-0.5">
                                    {row.citations.split(";").map((ref) => (
                                      <div key={ref} className="truncate">
                                        {ref}
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                              <td className="py-3 px-4 text-xs font-medium align-top whitespace-nowrap">
                                {row.outcome === "correct" && (
                                  <span className="inline-flex items-center gap-1.5 text-emerald-700">
                                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                                    <span>Correct</span>
                                  </span>
                                )}
                                {row.outcome === "correct_refusal" && (
                                  <span className="inline-flex items-center gap-1.5 text-slate-700">
                                    <ShieldAlert className="w-3.5 h-3.5 text-amber-700" aria-hidden="true" />
                                    <span>Correct Refusal</span>
                                  </span>
                                )}
                                {row.outcome === "running" && (
                                  <span className="inline-flex items-center gap-1.5 text-teal-700">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                    <span>Running</span>
                                  </span>
                                )}
                                {row.outcome === "pending" && (
                                  <span className="text-slate-400">Pending</span>
                                )}
                                {row.outcome !== "correct" &&
                                  row.outcome !== "correct_refusal" &&
                                  row.outcome !== "running" &&
                                  row.outcome !== "pending" && (
                                    <span className="inline-flex items-center gap-1.5 text-red-700">
                                      <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                                      <span>{row.outcome}</span>
                                    </span>
                                  )}
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr className="bg-slate-50/70">
                                <td colSpan={5} className="px-10 py-4 text-sm space-y-2">
                                  <div>
                                    <span className="text-xs font-semibold text-slate-500">
                                      Answer:
                                    </span>
                                    <p className="mt-1 text-slate-800 leading-relaxed">
                                      {row.answer || "No response recorded yet."}
                                    </p>
                                  </div>
                                  {row.notes && (
                                    <div>
                                      <span className="text-xs font-semibold text-red-700">
                                        Failure Notes:
                                      </span>
                                      <p className="mt-0.5 text-xs text-red-700">{row.notes}</p>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {activeTab === "library" && (
            <div className="max-w-3xl space-y-6">
              {activePolicy ? (
                <article className="bg-white border border-slate-200 rounded-xl p-6 lg:p-8 space-y-6">
                  <header className="pb-5 border-b border-slate-200 space-y-2">
                    <div className="text-xs font-mono text-slate-500">
                      {activePolicy.doc_id}.md
                    </div>
                    <h1 className="text-2xl font-bold text-slate-900">{activePolicy.title}</h1>
                    {activePolicy.metadataLine && (
                      <p className="text-xs text-slate-600">{activePolicy.metadataLine}</p>
                    )}
                  </header>

                  <div className="space-y-6">
                    {activePolicy.sections.map((sec) => {
                      const isHighlighted = highlightedSection === sec.section;
                      return (
                        <section
                          key={sec.section}
                          className={`p-4 rounded-lg transition-colors ${
                            isHighlighted
                              ? "bg-teal-50/70 border border-teal-300"
                              : "border border-transparent"
                          }`}
                        >
                          <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                            <FileText className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                            <span>
                              {sec.section}. {sec.section_title}
                            </span>
                          </h2>
                          <div className="mt-2.5 space-y-1.5 text-sm text-slate-700 leading-relaxed">
                            {sec.content.split(/\r?\n/).map((line, lineIdx) => {
                              const trimmed = line.trim();
                              if (!trimmed) return null;
                              if (trimmed.startsWith("- ")) {
                                return (
                                  <div key={lineIdx} className="flex items-start gap-2.5 pl-1">
                                    <span className="text-slate-400 select-none" aria-hidden="true">
                                      •
                                    </span>
                                    <span>{renderFormattedLine(trimmed.slice(2))}</span>
                                  </div>
                                );
                              }
                              return <p key={lineIdx}>{renderFormattedLine(trimmed)}</p>;
                            })}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                </article>
              ) : (
                <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
                  Loading policy documents...
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
