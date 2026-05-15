/**
 * broker/scrubber.ts — output scrubber (spec v3 §9).
 *
 * Defense-in-depth: every byte leaving `/api/broker/exec` (stdout + stderr)
 * passes through here so secret values that leaked into command output get
 * replaced by `***<NAME>***` before reaching the caller.
 *
 * Also covers common encodings: base64, base64url, URL-encoded, hex.
 */

export interface ScrubResult {
  scrubbed: string;
  triggered: boolean;
}

/**
 * Replace every occurrence of any `secrets` value (and common encodings of it)
 * in `output` with `***<NAME>***`.
 */
export function scrubOutput(output: string, secrets: Record<string, string>): ScrubResult {
  if (typeof output !== 'string' || output.length === 0) {
    return { scrubbed: output ?? '', triggered: false };
  }

  let result = output;
  let triggered = false;

  for (const [name, value] of Object.entries(secrets)) {
    if (!value) continue;
    const replacement = `***${name}***`;

    // 1. Literal
    if (result.includes(value)) {
      result = result.split(value).join(replacement);
      triggered = true;
    }

    // 2. base64
    const b64 = Buffer.from(value, 'utf8').toString('base64');
    if (b64 !== value && result.includes(b64)) {
      result = result.split(b64).join(replacement);
      triggered = true;
    }

    // 3. base64url
    const b64url = Buffer.from(value, 'utf8').toString('base64url');
    if (b64url !== value && b64url !== b64 && result.includes(b64url)) {
      result = result.split(b64url).join(replacement);
      triggered = true;
    }

    // 4. URL-encoded
    let enc: string | null = null;
    try { enc = encodeURIComponent(value); } catch { enc = null; }
    if (enc && enc !== value && result.includes(enc)) {
      result = result.split(enc).join(replacement);
      triggered = true;
    }

    // 5. Hex
    const hex = Buffer.from(value, 'utf8').toString('hex');
    if (hex !== value && result.includes(hex)) {
      result = result.split(hex).join(replacement);
      triggered = true;
    }
  }

  return { scrubbed: result, triggered };
}
