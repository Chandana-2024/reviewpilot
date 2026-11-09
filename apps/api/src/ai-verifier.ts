import Groq from "groq-sdk";
import { z } from "zod";
import type { Finding } from "@review-bot/review-engine";

/**
 * Batch verification of AI findings.
 *
 * For each AI finding we ask the LLM to confirm whether the issue is genuinely
 * supported by the provided source code. The model must return a JSON array where
 * each element contains:
 *   - id: string (the finding.id passed in)
 *   - status: "verified" | "rejected"
 *   - reason?: string (optional explanation when rejected)
 *
 * If the LLM call fails or the response cannot be parsed/validated, every
 * candidate is marked as "unavailable".
 */
export async function verifyAiFindings(
  findings: Finding[],
  sourceCode: string
): Promise<Finding[]> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) {
    // No key – treat as unavailable for all findings
    return findings.map((f) => ({
      ...f,
      verificationStatus: "unavailable",
      rejectionReason: "Groq API key not configured"
    } as Finding));
  }

  const client = new Groq({ apiKey });

  // Build a concise prompt containing the source and the list of findings to verify.
  const promptFindings = findings
    .map((f) => `- ID: ${f.id}\n  Rule: ${f.ruleId}\n  Title: ${f.title}\n  Line: ${f.line}, Column: ${f.column}\n  Evidence: "${f.evidence}"\n  Explanation: ${f.explanation}\n`)
    .join("\n");

  const systemMessage = [
    "You are a careful code‑review assistant.",
    "For each finding supplied below, decide whether the evidence truly supports the reported issue.",
    "Return a JSON array with objects containing: id, status (\"verified\" or \"rejected\"), and an optional reason when rejected.",
    "Do NOT invent evidence or change the line numbers. Only use the source code provided.",
    "If you cannot determine conclusively, mark the finding as rejected with a brief reason."
  ].join(" ");

  const userMessage = `Source code:\n<source>\n${sourceCode}\n</source>\n\nFindings to verify:\n${promptFindings}`;

  const responseSchema = z.object({
    verifications: z.array(
      z.object({
        id: z.string(),
        status: z.enum(["verified", "rejected"]),
        reason: z.string().optional()
      })
    )
  });

  try {
    const completion = await client.chat.completions.create({
      model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
      temperature: 0,
      max_tokens: 1500,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage }
      ],
      response_format: { type: "json_object" }
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) throw new Error("Empty response from verification model");

    const raw = JSON.parse(content);
    const parsed = responseSchema.parse(raw);

    const statusMap = new Map<string, { status: "verified" | "rejected"; reason?: string }>();
    for (const v of parsed.verifications) {
      const entry: { status: "verified" | "rejected"; reason?: string } = { status: v.status };
      if (v.reason !== undefined) entry.reason = v.reason;
      statusMap.set(v.id, entry);
    }

    return findings.map((f) => {
      const entry = statusMap.get(f.id);
      if (!entry) {
        // No explicit entry – treat as unavailable
        return { ...f, verificationStatus: "unavailable" } as Finding;
      }
      return {
        ...f,
        verificationStatus: entry.status,
        ...(entry.status === "rejected" && entry.reason ? { rejectionReason: entry.reason } : {})
      } as Finding;
    });
  } catch (err) {
    // Any error means verification could not be performed.
    return findings.map((f) => ({
      ...f,
      verificationStatus: "unavailable",
      rejectionReason: err instanceof Error ? err.message : String(err)
    } as Finding));
  }
}
