# Engineering Write-Up: Failure Analysis, Limitations & Improvements

**Project:** Company Policy Q&A Assistant (`Kestrel Nova Ltd`)  
**Scope:** Analysis of retrieval, grounding, refusal behavior, observed failures, and production roadmap across the 10-policy corpus and 15-question benchmark.

---

## 1. Where the Assistant Failed (and How It Was Diagnosed)

### A. Initial Partial Failure on Multi-Hop Numerical Reasoning (Q12)
In the first evaluation run, Question 12 (*"The company paid NGN 300,000 for my certification. If I resign 8 months after finishing it, what do I owe, and what happens to my unused annual leave?"*) successfully retrieved and cited both policy sections:
- `07_learning_and_development_policy#4` (50% repayment rule for courses over NGN 200,000 when resigning within 12 months)
- `01_annual_leave_policy#6` (accrued unused leave paid out at basic daily rate in final salary)

However, the answer stated only *"you must repay 50% of the cost"* without explicitly computing **NGN 150,000**. From an employee's perspective asking *"what do I owe?"*, failing to perform the simple arithmetic leaves the question half-answered.

**Fix:** Updated the generation system prompt with a general instruction to compute and state both the policy rule and the resulting figure whenever the user supplies concrete numbers. On re-evaluation, Q12 computed **NGN 150,000** cleanly while keeping both verbatim citations intact.

### B. Batch Embedding API Mismatch During Development
When initially indexing the 48 policy sections, passing an array of 20 strings directly to `embedContent({ contents: [...] })` returned a single pooled embedding vector instead of 20 independent vectors. Switching to bounded-concurrency per-section embedding calls (`concurrency = 4`) combined with a SHA-256 content-hashed local cache (`.rag-cache.json`) resolved indexing accuracy and reduced warm restarts to `< 5ms`.

### C. Upstream Capacity & Free-Tier Quota Exhaustion (`503` / `429`)
During repeated evaluation bursts:
- `gemini-4-hydrogen` intermittently stalled up to ~46 seconds before returning `503 UNAVAILABLE` under high demand, pushing single requests close to the 60-second contract ceiling.
- After 20 requests/day on the free tier, `gemini-4-hydrogen` returned `429 RESOURCE_EXHAUSTED`, causing noisy error logs on every subsequent request.

**Fix:** Implemented an 8-second `Promise.race` timeout guard on the primary model, per-model cooldown tracking (`markModelCooldown`) on quota exhaustion, and deterministic fallback to `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite`. End-to-end latency dropped to `0.9s–8.0s` across all 15 questions.

### D. Evaluation Phrasing Sensitivity (`11 / 3 / 1` vs `12 / 3 / 0`)
In repeated live runs, deterministic substring checks on answer prose (e.g., requiring `"31 march"` vs `"March 31"`, or `"150,000"` vs `"150000"`) occasionally flagged factually accurate paraphrases as `partially_correct`. Expanding the evaluator to accept equivalent number/date representations eliminated false negatives while preserving strict verbatim checking on `citations[].quote`.

---

## 2. Known Limitations

1. **Corpus-Size Assumption (`topK = 8`):**  
   Retrieving 8 out of 48 sections (~17% of the corpus) gives near-100% recall on two-document questions (Q11, Q12). If the policy library scaled to 200+ documents (thousands of sections), a single dense query vector could crowd out secondary sub-questions.

2. **Binary Refusal Contract for Mixed Compound Questions:**  
   `API_CONTRACT.md` defines a single boolean `answered` per request. If a user asks a compound question where half is covered in policy (e.g., *"How much paternity leave do I get, and can I bring my dog to the office?"*), a binary `answered` field cannot cleanly represent "partially answered, partially refused" without custom prose.

3. **Prompt-Level Grounding vs. Semantic Verification:**  
   While `verifyQuoteInDocument` guarantees every returned `quote` appears word-for-word in `policies/*.md`, it verifies *quote existence*, not whether the generated `answer` faithfully entails only that quote (natural language inference / faithfulness).

4. **Static Re-Indexing on Process Boot:**  
   Policies are loaded from disk at startup and cached by SHA-256 hash. Hot-editing `policies/*.md` while the server is running requires a restart (or adding a file watcher / reload hook) to refresh the in-memory vector store.

---

## 3. What I Would Improve Next

1. **Query Decomposition for Multi-Part Questions:**  
   Add a lightweight pre-retrieval step for compound questions that splits multi-clause queries into independent sub-queries (e.g., *hotel limit* + *expense approval*), retrieves top-4 per sub-query, and deduplicates before generation. This keeps recall high even at 10x–100x corpus size.

2. **Cross-Encoder Reranking & Calibrated Abstention Threshold:**  
   Combine `gemini-embedding-2` recall (`topK = 15`) with a reranking pass (`topN = 5`) and calibrate a cosine-similarity abstention threshold on a held-out adversarial set (near-miss out-of-scope questions like *"dental insurance"* or *"bereavement leave"* that share HR vocabulary with `02_sick_leave_policy.md`).

3. **Automated Faithfulness / Entailment Check (NLI):**  
   Add a lightweight post-generation verification step (or `gemini-decision-1` calibrated rubric check) verifying that every numerical claim in `answer` is strictly entailed by the verified `citations[]` quotes—preventing subtle hallucinated arithmetic or misread thresholds.

4. **Semantic Evaluation Harness (`evaluate.ts`):**  
   Keep programmatic `API_CONTRACT.md` validation (schema types, HTTP codes, verbatim quote matching) deterministic, while pairing answer correctness checks with an LLM-as-judge rubric over a larger 50+ question adversarial benchmark (negations, grade-specific overtime rules in `10_working_hours_and_overtime_policy.md`, and numeric boundary cases like `NGN 50,000` vs `NGN 50,001`).
