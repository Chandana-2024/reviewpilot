
import Groq from "groq-sdk";
import { z } from "zod";
import type { Finding } from "@review-bot/review-engine";

/**
 * Batch verification of AI findings.
 *
 * The model must return a JSON object containing a verifications array.
 * Each verification contains:
 * - id: finding ID
 * - status: verified or rejected
 * - reason: optional explanation
 *
 * Missing or duplicate verification IDs are treated as unavailable.
 * API errors and invalid responses also result in unavailable findings.
 */
export async function verifyAiFindings(
  findings: Finding[],
  sourceCode: string
): Promise<Finding[]> {
  // No findings means no need to call the AI model.
  if (findings.length === 0) {
    return [];
  }

  const apiKey = process.env.GROQ_API_KEY?.trim();

  // Without an API key, verification cannot be performed.
  if (!apiKey) {
    return findings.map((finding) => ({
      ...finding,
      verificationStatus: "unavailable",
      rejectionReason: "Groq API key not configured",
    } as Finding));
  }

  const client = new Groq({ apiKey });

  // Prepare findings for the verification prompt.
  const promptFindings = findings
    .map(
      (finding) =>
        `- ID: ${finding.id}\n` +
        `  Rule: ${finding.ruleId}\n` +
        `  Title: ${finding.title}\n` +
        `  Line: ${finding.line}, Column: ${finding.column}\n` +
        `  Evidence: "${finding.evidence}"\n` +
        `  Explanation: ${finding.explanation}\n`
    )
    .join("\n");

  const systemMessage = [
    "You are a careful code-review assistant.",
    "For each finding, decide whether the evidence truly supports the reported issue.",
    'Return a JSON object with a "verifications" array.',
    'Each element must contain an id and a status of "verified" or "rejected".',
    "Include an optional reason when rejecting a finding.",
    "Do not invent evidence or change line numbers.",
    "Only use the supplied source code.",
    "If you cannot determine conclusively, mark the finding as rejected with a brief reason.",
  ].join(" ");

  const userMessage =
    `Source code:\n<source>\n${sourceCode}\n</source>\n\n` +
    `Findings to verify:\n${promptFindings}`;

  // Validate the model response before using it.
  const responseSchema = z.object({
    verifications: z.array(
      z.object({
        id: z.string(),
        status: z.enum(["verified", "rejected"]),
        reason: z.string().optional(),
      })
    ),
  });

  try {
    const completion = await client.chat.completions.create({
      model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
      temperature: 0,
      max_tokens: 1500,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage },
      ],
      response_format: { type: "json_object" },
    });

    const content = completion.choices[0]?.message?.content;

    if (!content) {
      throw new Error("Empty response from verification model");
    }

    // Parse JSON and validate its structure.
    const raw = JSON.parse(content);
    const parsed = responseSchema.parse(raw);

    type VerificationStatus =
      | "verified"
      | "rejected"
      | "unavailable";

    type VerificationEntry = {
      status: VerificationStatus;
      reason?: string;
    };

    const statusMap = new Map<string, VerificationEntry>();

    // Count how many times each ID occurs.
    const idCounts = new Map<string, number>();

    for (const verification of parsed.verifications) {
      idCounts.set(
        verification.id,
        (idCounts.get(verification.id) ?? 0) + 1
      );
    }

    // Build a map of verification results.
    for (const verification of parsed.verifications) {
      if ((idCounts.get(verification.id) ?? 0) > 1) {
        statusMap.set(verification.id, {
          status: "unavailable",
          reason: "Duplicate verification ID",
        });

        continue;
      }

      statusMap.set(verification.id, {
        status: verification.status,
        ...(verification.reason !== undefined
          ? { reason: verification.reason }
          : {}),
      });
    }

    // Match each original finding with its verification result.
    return findings.map((finding) => {
      const entry = statusMap.get(finding.id);

      // Missing verification result means unavailable.
      if (!entry) {
        return {
          ...finding,
          verificationStatus: "unavailable",
        } as Finding;
      }

      return {
        ...finding,
        verificationStatus: entry.status,
        ...(entry.reason
          ? { rejectionReason: entry.reason }
          : {}),
      } as Finding;
    });
  } catch (error) {
    // Any API, JSON parsing, or validation error makes
    // verification unavailable for all submitted findings.
    const reason =
      error instanceof Error ? error.message : String(error);

    return findings.map((finding) => ({
      ...finding,
      verificationStatus: "unavailable",
      rejectionReason: reason,
    } as Finding));
  }
}
