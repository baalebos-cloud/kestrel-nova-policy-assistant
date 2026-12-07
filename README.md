# Company Policy Q&A Assistant (RAG with Citations)

A Retrieval-Augmented Generation (RAG) REST service (plus optional inspection UI) for **Kestrel Nova Ltd** that answers employee questions strictly from the 10 provided company policy documents (`policies/*.md`), cites exact verbatim quotes with document and section references, and refuses out-of-scope questions instead of guessing.

---

## 1. Setup & Running the Service

### Prerequisites
- **Node.js** `>= 20` (verified on `v22.23.5`)
- **npm**
- A **Gemini API key** (`GEMINI_API_KEY`)

### Quick Start (3 Commands)

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Open `.env` and set your key (do **not** commit `.env` to Git):
   ```env
   GEMINI_API_KEY="your_gemini_api_key_here"
   PORT=8000
   ```

3. **Start the service (listens on port `8000` by default, configurable via `PORT`):**
   ```bash
   npm start
   ```

### Verify Endpoints

- **Health check (`GET /health`):**
  ```bash
  curl http://localhost:8000/health
  # {"status":"ok"}
  ```

- **Ask an answerable policy question (`POST /ask`):**
  ```bash
  curl -X POST http://localhost:8000/ask \
    -H "Content-Type: application/json" \
    -d '{"question": "How much paternity leave do I get?"}'
  ```
  Example `200` response:
  ```json
  {
    "question": "How much paternity leave do I get?",
    "answered": true,
    "answer": "Fathers and partners receive 10 working days of paternity leave at full pay. It must be taken within 3 months of the child's birth or adoption and may be taken in up to two blocks.",
    "citations": [
      {
        "doc_id": "08_parental_leave_policy",
        "section": "2",
        "quote": "Fathers and partners receive **10 working days** of paternity leave at full pay. It must be taken within **3 months** of the child's birth or adoption and may be taken in up to two blocks."
      }
    ]
  }
  ```

- **Ask an out-of-scope question (`POST /ask`):**
  ```bash
  curl -X POST http://localhost:8000/ask \
    -H "Content-Type: application/json" \
    -d '{"question": "Can I bring my dog to the office?"}'
  ```
  Example `200` refusal response:
  ```json
  {
    "question": "Can I bring my dog to the office?",
    "answered": false,
    "answer": "The policy documents do not contain information about this.",
    "citations": []
  }
  ```

- **Error handling (`API_CONTRACT.md`):**
  - Missing, non-string, empty, or `> 1000` character `question` returns **`422`** (`{ "error": "..." }`).
  - Malformed JSON returns **`400`** (`{ "error": "..." }`).
  - Upstream provider errors or timeouts return **`500`** (`{ "error": "..." }`), never `200` with `answered: false`.

### Run the 15-Question Evaluation

With the service running on port `8000`:
```bash
API_URL=http://localhost:8000 npm run evaluate
```
Or standalone (reading `GEMINI_API_KEY` from `.env`):
```bash
npm run evaluate
```
This runs all 15 questions in `test_questions.csv`, verifies every returned citation verbatim against `policies/*.md`, prints per-question results, and writes `results.csv`.

### Run Automated Contract & Unit Tests

```bash
npm test
```
Runs offline tests (`tests/contract.test.ts`) verifying section parsing across all 10 policies, verbatim quote checking, HTTP `GET /health` & `POST /ask` (`400`/`422`) validation, and `results.csv` integrity without consuming API quota.

---

## 2. Models Used

- **Embedding model:** `gemini-embedding-2` (via the official `@google/genai` SDK `ai.models.embedContent`).
- **Generation model:** `gemini-4-hydrogen` (structured JSON output via `responseSchema` with `ThinkingLevel.LOW`), with an 8-second response guard and automatic cooldown-aware fallback to `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite` if the primary model hits transient `503 UNAVAILABLE` spikes or `429 RESOURCE_EXHAUSTED` free-tier daily quota limits (`20` requests/day on `gemini-4-hydrogen`).

---

## 3. Design Choices & Rationale

### A. How Documents Are Split (`src/server/policyLoader.ts`)
- **Strategy:** Section-aware Markdown structural splitting on top-level numbered headings (`## <N>. <Title>`), producing **48 chunks** across the 10 policy documents.
- **Why:** Fixed-character or sliding-window chunking often separates headings from bullet rules or loses exact section numbers required by `API_CONTRACT.md` (`citations[].section`). Splitting by top-level sections keeps each rule complete, maps 1-to-1 to `(doc_id, section)`, and preserves verbatim source text for exact quote checking.
- **Context enrichment:** For embedding only, each chunk is prefixed with its document title, `doc_id`, and section heading (`${doc_title} (${doc_id}) — Section ${section}: ${section_title}\n${content}`) so short sections retain full policy context.

### B. Embedding Model & In-Memory Vector Store (`src/server/ragEngine.ts`)
- **Strategy:** All 48 section chunks are embedded with `gemini-embedding-2` and stored in an in-memory array alongside their metadata.
- **Why:** With 48 compact chunks, an in-memory vector store performs exact brute-force cosine similarity in under 1 millisecond with zero external database setup. Embeddings are cached locally in `.rag-cache.json` (gitignored) keyed by a SHA-256 hash of `policies/*.md` and the embedding model name, enabling instant restarts while automatically invalidating if any policy file changes.

### C. How Many Chunks Are Retrieved & Scoring (`topK = 8`)
- **Strategy:** Each question is embedded with `gemini-embedding-2` and ranked against all 48 chunks using hybrid scoring, retrieving the **top 8 chunks** (`topK = 8`):
  ```text
  score = 0.82 * cosine_similarity + 0.18 * lexical_overlap
  ```
- **Why `topK = 8` + hybrid scoring:** Multi-part questions span multiple policies—for example, Q11 combines *Business Travel* hotel limits (`04_business_travel_policy#4`) with *Expense Reimbursement* approval thresholds (`05_expense_reimbursement_policy#3`), and Q12 combines *Learning & Development* certification repayment (`07_learning_and_development_policy#4`) with *Annual Leave* exit payout (`01_annual_leave_policy#6`). Retrieving 8 chunks (~17% of the corpus) with an 18% lexical keyword boost ensures secondary clauses (such as `"unused annual leave"`, `"approve"`, or `"NGN 50,000"`) reliably enter the prompt alongside the primary topic without diluting grounding precision.

### D. How Refusal & Citation Verification Work
Grounding and refusal are enforced across three layers:
1. **Strict Prompt & Structured JSON Schema:** The system instruction restricts the model exclusively to the retrieved passages, forbids extrapolation, instructs it to return `answered: false` and `citations: []` when the answer is not present, and requires word-for-word quotes.
2. **Programmatic Verbatim Quote Verification (`verifyQuoteInDocument`):** Every citation returned by the model is checked against the actual `.md` file on disk (ignoring Markdown symbols `**`, `#`, `-` and extra whitespace, matching `API_CONTRACT.md`) and normalized to the exact verbatim line(s) from the source section. Unverified or hallucinated citations are stripped.
3. **Fail-Safe Refusal Gate:** If `answered` is `true` but zero citations pass verbatim verification, the engine refuses safely (`answered: false`, `citations: []`) rather than returning an ungrounded claim.

---

## 4. Repository Structure

```text
├── policies/                  # 10 fictional Kestrel Nova Ltd policy documents (.md)
├── src/
│   ├── server/
│   │   ├── geminiClient.ts    # Server-side @google/genai client (reads GEMINI_API_KEY)
│   │   ├── policyLoader.ts    # Markdown section parser & verbatim quote verifier
│   │   └── ragEngine.ts       # Vector index, hybrid retrieval, grounded generation & fallback
│   ├── App.tsx                # Optional web console (Ask Assistant, Live Eval, Policy Library)
│   └── index.css              # Tailwind CSS entry
├── server.ts                  # Express server exposing GET /health and POST /ask
├── evaluate.ts                # 15-question benchmark & API_CONTRACT quote validator
├── tests/
│   └── contract.test.ts       # Automated unit, contract & deliverable tests (npm test)
├── test_questions.csv         # Provided 15 benchmark questions
├── results.csv                # Recorded evaluation output for all 15 questions
├── API_CONTRACT.md            # Endpoint & results.csv specification
├── WRITEUP.md                 # 1–2 page failure analysis, limitations & improvements
├── .env.example               # Required environment variable template (no secrets)
└── README.md
```

---

## 5. Where the Assistant Failed, Known Limitations & Improvements

### Observed Failures & Variances
1. **Initial Q12 Partial Failure (Fixed):** On the first evaluation run, Q12 (*"The company paid NGN 300,000 for my certification. If I resign 8 months after finishing it, what do I owe, and what happens to my unused annual leave?"*) retrieved and cited both correct policies (`07_learning_and_development_policy#4` and `01_annual_leave_policy#6`) and correctly stated `"you must repay 50% of the cost"`, but failed the exact-amount check (`NGN 150,000`) because it did not compute the Naira figure. Refining the system prompt to explicitly compute resulting amounts alongside policy rules when users provide concrete figures resolved this (bringing Q1–Q12 to 12/12 on the recorded `results.csv` run).
2. **Live-Run Phrasing Variance (`11 / 3 / 1` vs `12 / 3 / 0`):** During repeated live runs in the UI evaluator, non-deterministic LLM phrasing occasionally triggers strict literal-substring checks in `EXPECTED_EVAL_RULES` (for example, writing `"March 31"` instead of `"31 March"` on Q2, or `"50%"` without `"150,000"` on Q12), or hits a transient free-tier rate/quota limit before cooldown routing engages.
3. **Upstream Quota & Capacity Spikes:** On the Gemini Free Tier, `gemini-4-hydrogen` enforces a 20 requests/day limit (`429 RESOURCE_EXHAUSTED`) and intermittently experienced `503 UNAVAILABLE` spikes during testing. Adding an 8-second timeout race and per-model cooldown routing to `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` kept responses between `0.9s` and `8.0s` (well inside the 60s contract limit).

### Known Limitations & What I Would Improve
- **Corpus Scaling:** Retrieving `topK = 8` works well for 48 sections, but if the handbook grew to hundreds of documents, single-vector retrieval could miss secondary clauses in multi-hop questions. Adding query decomposition (splitting compound questions into sub-queries) and cross-encoder reranking would preserve recall at scale.
- **Evaluation Robustness:** `evaluate.ts` currently combines programmatic verbatim quote verification with deterministic substring checks on answers. Adding semantic/LLM-as-judge equivalence checks (while keeping strict programmatic quote verification) would avoid false-negative `partially_correct` flags on valid paraphrases like `"March 31"` vs `"31 March"`.
- **Mixed In-Scope / Out-of-Scope Questions:** Because `API_CONTRACT.md` models `answered` as a single boolean, a compound question where one part is covered and another part is missing from the policies forces a binary choice rather than per-clause answering/refusal.

---

## 6. Evaluation Summary (`results.csv`)

Results recorded from running `evaluate.ts` against all 15 questions in `test_questions.csv`:

- **Correct answers:** `12` (Questions 1–12, including multi-document synthesis on Q11 and Q12, all passing verbatim quote verification)
- **Correct refusals:** `3` (Questions 13–15: pension contribution, dog in office, employee stock option vesting)
- **Failures:** `0`
