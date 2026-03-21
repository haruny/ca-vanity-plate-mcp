#!/usr/bin/env node
/**
 * California Vanity License Plate MCP Server
 *
 * Checks personalized plate availability via the CA DMV's internal API
 * (https://www.dmv.ca.gov/wasapp/ipp2/checkPers.do) and validates plates
 * against California's published configuration rules.
 *
 * Credits:
 *   API reverse-engineering by JonLuca DeCaro
 *   https://github.com/jonluca/CA-DMV-Plate-Finder
 *   https://blog.jonlu.ca/posts/ca-plate-checker
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// CA DMV API constants
// ---------------------------------------------------------------------------

// Both session init and plate checks use the same endpoint (confirmed from jonluca/CA-DMV-Plate-Finder)
const CHECK_URL = "https://www.dmv.ca.gov/wasapp/ipp2/checkPers.do";

// Default plate type used by the DMV ordering system for standard CA plates
const DEFAULT_PLATE_TYPE = "Z";
const DEFAULT_PLATE_NAME = "California 1960s Legacy";
const DEFAULT_VEHICLE_TYPE = "AUTO";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * California personalized plate rules (Vehicle Code §§5101-5108):
 *  • 2–7 characters
 *  • Letters A–Z and digits 1–9 only (digit 0 is prohibited; use letter O)
 *  • Cannot use 1 and I, or O and 0/Q interchangeably (0 is banned outright)
 *  • Spaces are allowed as positional separators but plates must not be
 *    all-spaces and cannot start or end with a space
 */

const VALID_CHARS_RE = /^[A-Z1-9 ]+$/;

interface ValidationResult {
  valid: boolean;
  errors: string[];
  normalized: string;
  autoCorrections: string[];
}

function validatePlate(raw: string): ValidationResult {
  const errors: string[] = [];
  const autoCorrections: string[] = [];

  // Auto-correct digit 0 → letter O before any validation
  const corrected = raw.replace(/0/g, "O");
  if (corrected !== raw) {
    autoCorrections.push(`Digit "0" (zero) automatically changed to letter "O".`);
  }

  const normalized = corrected.toUpperCase().trim();

  if (normalized.length === 0) {
    return { valid: false, errors: ["Plate cannot be empty."], normalized, autoCorrections };
  }

  // Strip spaces for length check (spaces occupy physical positions on plate)
  const withoutSpaces = normalized.replace(/ /g, "");
  const effectiveLen = withoutSpaces.length;

  if (effectiveLen < 2) {
    errors.push("Plate must have at least 2 non-space characters.");
  }
  if (normalized.length > 7) {
    errors.push("Plate cannot exceed 7 characters (including spaces).");
  }
  if (normalized.startsWith(" ") || normalized.endsWith(" ")) {
    errors.push("Plate cannot start or end with a space.");
  }

  if (!VALID_CHARS_RE.test(normalized)) {
    const badChars = [...new Set(normalized.replace(/[A-Z1-9 ]/g, ""))].join(", ");
    errors.push(
      `Invalid characters: ${badChars}. Only A–Z, 1–9, and spaces are allowed.`
    );
  }

  return { valid: errors.length === 0, errors, normalized, autoCorrections };
}

// ---------------------------------------------------------------------------
// DMV session & availability check
// ---------------------------------------------------------------------------

interface SessionInfo {
  jsessionId: string;
}

async function initSession(): Promise<SessionInfo> {
  const body = new URLSearchParams({
    acknowledged: "true",
    _acknowledged: "on",
  });

  const res = await fetch(CHECK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": BROWSER_UA,
      Referer: "https://www.dmv.ca.gov/",
    },
    body: body.toString(),
    redirect: "manual",
  });

  // The session cookie may arrive via Set-Cookie or a redirect
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = setCookie.match(/JSESSIONID=([^;]+)/);
  if (!match) {
    throw new Error("Failed to obtain JSESSIONID from DMV — the site may have changed.");
  }
  return { jsessionId: match[1] };
}

type AvailabilityCode = "AVAILABLE" | "UNAVAILABLE" | "UNKNOWN" | "ERROR";

interface AvailabilityResult {
  plate: string;
  code: AvailabilityCode;
  message: string;
}

async function checkAvailability(
  plate: string,
  session: SessionInfo,
  plateType = DEFAULT_PLATE_TYPE,
  vehicleType = DEFAULT_VEHICLE_TYPE
): Promise<AvailabilityResult> {
  const chars = plate.padEnd(7, " ").split("").slice(0, 7);

  const params: Record<string, string> = {
    plateType,
    plateName: DEFAULT_PLATE_NAME,
    plateLength: "7",
    vehicleType,
  };
  chars.forEach((ch, i) => {
    params[`plateChar${i}`] = ch;
  });

  const body = new URLSearchParams(params);

  let res: Response;
  try {
    res = await fetch(CHECK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": BROWSER_UA,
        Referer: CHECK_URL,
        Cookie: `JSESSIONID=${session.jsessionId}`,
      },
      body: body.toString(),
    });
  } catch (err) {
    return {
      plate,
      code: "ERROR",
      message: `Network error contacting DMV: ${String(err)}`,
    };
  }

  if (!res.ok) {
    return {
      plate,
      code: "ERROR",
      message: `DMV returned HTTP ${res.status}. The session may have expired or the API changed.`,
    };
  }

  let data: unknown;
  const text = await res.text();
  try {
    data = JSON.parse(text);
  } catch {
    // Some responses are HTML (error pages) — treat as unknown
    return {
      plate,
      code: "UNKNOWN",
      message: "DMV returned a non-JSON response. The plate status could not be determined.",
    };
  }

  const obj = data as Record<string, unknown>;
  const rawCode = String(obj.code ?? "").toUpperCase();

  if (rawCode === "AVAILABLE") {
    return { plate, code: "AVAILABLE", message: "This plate configuration is available." };
  }
  if (rawCode === "UNKNOWN") {
    return {
      plate,
      code: "UNKNOWN",
      message: "The DMV could not determine availability (plate may be pending review).",
    };
  }
  return {
    plate,
    code: "UNAVAILABLE",
    message: `This plate is not available (DMV code: ${rawCode || "none"}).`,
  };
}

// ---------------------------------------------------------------------------
// MCP server setup
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "vanity-plate-mcp",
  version: "1.0.0",
});

// ── Tool 1: validate_plate ──────────────────────────────────────────────────

server.tool(
  "validate_plate",
  "Validate a California personalized plate configuration against DMV rules " +
    "(character set, length, prohibited characters) WITHOUT making a network request. " +
    "Use this first to catch obvious problems before calling check_plate.",
  {
    plate: z
      .string()
      .describe(
        "The desired plate text (1–7 chars, letters A–Z and digits 1–9, spaces allowed as separators). Case-insensitive."
      ),
  },
  async ({ plate }) => {
    const result = validatePlate(plate);
    const lines: string[] = [];

    lines.push(`Plate: "${result.normalized}"`);
    if (result.autoCorrections.length > 0) {
      lines.push("Auto-corrections applied:");
      result.autoCorrections.forEach((c) => lines.push(`  ⚡ ${c}`));
    }
    lines.push(`Valid: ${result.valid ? "Yes" : "No"}`);

    if (result.errors.length > 0) {
      lines.push("\nRule violations:");
      result.errors.forEach((e) => lines.push(`  • ${e}`));
    } else {
      lines.push("\nAll format rules pass. You can now call check_plate to verify availability.");
    }

    lines.push("\nCalifornia personalized plate rules summary:");
    lines.push("  • 2–7 total characters (letters A–Z, digits 1–9, and spaces)");
    lines.push("  • Digit 0 (zero) is prohibited — use the letter O");
    lines.push("  • Cannot start or end with a space");
    lines.push("  • DMV will refuse plates with offensive, vulgar, or misleading content");

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// ── Tool 2: check_plate ────────────────────────────────────────────────────

server.tool(
  "check_plate",
  "Check whether a specific California personalized license plate configuration " +
    "is available via the CA DMV's online system. Validates the plate format first, " +
    "then queries the DMV. Returns AVAILABLE, UNAVAILABLE, UNKNOWN, or ERROR.",
  {
    plate: z
      .string()
      .describe(
        "The desired plate text (2–7 chars, letters A–Z and digits 1–9, spaces allowed as separators). Case-insensitive."
      ),
    vehicle_type: z
      .enum(["AUTO", "MOTORCYCLE"])
      .optional()
      .describe("Vehicle type (default: AUTO). Motorcycles allow only 2–6 characters."),
  },
  async ({ plate, vehicle_type = "AUTO" }) => {
    // Local validation first
    const validation = validatePlate(plate);
    if (!validation.valid) {
      return {
        content: [
          {
            type: "text",
            text:
              `"${validation.normalized}" failed validation and was not sent to the DMV.\n\n` +
              `Errors:\n${validation.errors.map((e) => `  • ${e}`).join("\n")}`,
          },
        ],
      };
    }

    // Motorcycle plates cap at 6 characters
    if (vehicle_type === "MOTORCYCLE" && validation.normalized.replace(/ /g, "").length > 6) {
      return {
        content: [
          {
            type: "text",
            text: "Motorcycle plates allow a maximum of 6 non-space characters.",
          },
        ],
      };
    }

    let session: SessionInfo;
    try {
      session = await initSession();
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Failed to start DMV session: ${String(err)}`,
          },
        ],
      };
    }

    const result = await checkAvailability(validation.normalized, session, DEFAULT_PLATE_TYPE, vehicle_type);

    const lines: string[] = [];
    if (validation.autoCorrections.length > 0) {
      validation.autoCorrections.forEach((c) => lines.push(`⚡ ${c}`));
    }
    lines.push(`Plate:  "${result.plate}"`);
    lines.push(`Status: ${result.code}`);
    lines.push(`Detail: ${result.message}`);

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// ── Tool 3: check_plates_bulk ──────────────────────────────────────────────

server.tool(
  "check_plates_bulk",
  "Check availability of multiple California personalized plate configurations " +
    "in a single call. Validates each plate locally, then queries the DMV for valid ones. " +
    "Useful for exploring variations of a desired phrase.",
  {
    plates: z
      .array(z.string())
      .min(1)
      .max(20)
      .describe("List of plate texts to check (max 20). Case-insensitive."),
    vehicle_type: z
      .enum(["AUTO", "MOTORCYCLE"])
      .optional()
      .describe("Vehicle type applied to all plates (default: AUTO)."),
  },
  async ({ plates, vehicle_type = "AUTO" }) => {
    const lines: string[] = [`Checking ${plates.length} plate(s)…\n`];

    // Validate all plates first
    const validated = plates.map((p) => ({ raw: p, validation: validatePlate(p) }));
    const toCheck = validated.filter((v) => v.validation.valid);
    const invalid = validated.filter((v) => !v.validation.valid);

    // Report invalid upfront
    if (invalid.length > 0) {
      lines.push("── Invalid plates (skipped) ──");
      invalid.forEach(({ raw, validation }) => {
        lines.push(`  "${raw.toUpperCase()}" → ${validation.errors.join("; ")}`);
      });
      lines.push("");
    }

    if (toCheck.length === 0) {
      lines.push("No valid plates to check.");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    // Obtain a single session for all checks
    let session: SessionInfo;
    try {
      session = await initSession();
    } catch (err) {
      lines.push(`Failed to start DMV session: ${String(err)}`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    // Check plates sequentially (the DMV rate-limits aggressively)
    lines.push("── Availability results ──");
    for (const { validation } of toCheck) {
      const result = await checkAvailability(validation.normalized, session, DEFAULT_PLATE_TYPE, vehicle_type);
      const symbol =
        result.code === "AVAILABLE" ? "✓" : result.code === "UNAVAILABLE" ? "✗" : "?";
      const correction = validation.autoCorrections.length > 0
        ? ` [⚡ ${validation.autoCorrections.join("; ")}]`
        : "";
      lines.push(`  ${symbol} "${result.plate}"${correction} — ${result.code}: ${result.message}`);
    }

    const available = toCheck.filter((_, i) => {
      // We'll recheck below — easier to re-run since results are short-lived
      return false; // placeholder; summary computed from output above
    });
    void available;

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// ── Tool 4: list_plate_rules ───────────────────────────────────────────────

server.tool(
  "list_plate_rules",
  "Return a comprehensive summary of California DMV rules for personalized license plates, " +
    "including character limits, allowed characters, prohibited content, and tips for " +
    "choosing an approvable plate.",
  {},
  async () => {
    const rules = `
California Personalized License Plate Rules
===========================================
Source: CA Vehicle Code §§5101-5108 and DMV Vehicle Industry Registration
        Procedures Manual §21.180

CHARACTER RULES
───────────────
• Length:     2–7 characters for standard/auto plates
              2–6 characters for motorcycles
• Allowed:    Letters A–Z (uppercase)
              Digits 1–9
              Spaces (as positional separators — cannot start or end with a space)
• Prohibited: Digit 0 (zero) — use the letter O instead
              Characters not in A–Z / 1–9 / space (e.g., !, @, #, hyphens)

INTERCHANGEABILITY RESTRICTIONS
────────────────────────────────
The DMV will reject configurations that use characters interchangeably in a way
that could cause confusion with existing plates:
  • Digit "1" and letter "I"
  • Letter "O", digit "0" (already banned), and letter "Q"

CONTENT RESTRICTIONS (§21.180 Mandatory Refusal)
─────────────────────────────────────────────────
The DMV MUST refuse any configuration that:
  • Has a sexual connotation or is a vulgar term
  • Is a term of contempt, prejudice, or bigotry toward any group
  • Is a swear word or is profane/obscene
  • Degrades or insults a person or group
  • Could be misleading as a law enforcement identifier
  • Has been deleted from the regular license plate series
  • Is a foreign-language, slang, phonetic spelling, or mirror image
    of any of the above prohibited categories
  • Refers to illegal activities

AVAILABILITY
────────────
  • A plate is only available if no other vehicle in California currently
    holds that exact configuration.
  • Plates held by other owners are UNAVAILABLE regardless of how they differ
    visually from yours (e.g., spacing differences are ignored).

ORDERING
────────
  • Online ordering is for original requests only.
  • Renewals, transfers, and replacements require form REG 17.
  • Processing fee: varies by plate type + 1.95% credit/debit surcharge.
    `.trim();

    return { content: [{ type: "text", text: rules }] };
  }
);

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
