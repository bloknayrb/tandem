import crypto from "crypto";
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import type { LicenseMetadata, SignedLicense } from "../../src/server/license/license-types.js";
import {
  KEYS_BY_ID,
  keyIdForPublicKey,
  TRUSTED_PUBLIC_KEYS,
} from "../../src/server/license/public-key.js";
import { canonicalize, verifyLicense } from "../../src/server/license/verifier.js";

describe("Licensing Core", () => {
  describe("canonicalize", () => {
    it("should deterministically order keys", () => {
      const obj1 = { name: "User", email: "user@example.com", age: 30 };
      const obj2 = { age: 30, name: "User", email: "user@example.com" };
      expect(canonicalize(obj1)).toBe(canonicalize(obj2));
      expect(canonicalize(obj1)).toBe('{"age":30,"email":"user@example.com","name":"User"}');
    });

    it("should handle nested arrays and nulls", () => {
      const obj = { b: null, a: [1, 2, { d: 4, c: 3 }] };
      expect(canonicalize(obj)).toBe('{"a":[1,2,{"c":3,"d":4}],"b":null}');
    });
  });

  describe("Production Key Verification", () => {
    /**
     * Pin the exact shipped verification keys, by id and fingerprint.
     *
     * A malformed PEM already fails at module load (`buildKeyMap` parses every
     * key), and the round-trip below is skipped whenever `keys/` is absent,
     * which in CI is always (it's gitignored and never checked in). So before
     * this test, a silent skip read as a pass and NOTHING verified which key
     * the product actually ships. Swapping a key — by a bad merge, a stray
     * paste from a dev keypair, or a rebase that resurrected an old line —
     * would have been invisible until customers' licenses stopped verifying in
     * the field.
     *
     * Update `EXPECTED_KEYS` deliberately, in the same commit as a real key
     * rotation (docs/licensing-operations.md §0), never to make a red test green.
     *
     * Each hash is over the base64 body with all whitespace stripped, so it is
     * immune to CRLF/LF checkout differences (see the `core.autocrlf` gotcha in
     * CLAUDE.md) and to reflowing the PEM.
     */
    it("ships the pinned production public keys (ids + fingerprints)", () => {
      const EXPECTED_KEYS: Record<string, string> = {
        c24dd9f66f449a56: "5338be0ec1f889c926c640425b0b95956cb5acf92e9f870789aed98c28d6d636",
      };
      const actual: Record<string, string> = {};
      for (const [id, pem] of Object.entries(KEYS_BY_ID)) {
        const body = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
        actual[id] = crypto.createHash("sha256").update(body).digest("hex");
      }
      // Anti-vacuity: an empty map would compare equal to an empty expectation.
      expect(Object.keys(actual).length).toBe(TRUSTED_PUBLIC_KEYS.length);
      expect(actual).toEqual(EXPECTED_KEYS);
    });

    // `keys/tandem-<id>.pem` is the name `generate-keys.ts` writes, so the file
    // for each trusted id is the one private key that should pair with it.
    // Skipped — visibly, not by an early `return` that reads as a pass — when the
    // private key is absent, which is always the case in CI and the reason the
    // fingerprint test above exists. This one only adds value on an operator's
    // machine, where it proves the checked-in public key and the local private
    // key are actually a pair. The verifier's success path runs in CI through
    // `_verifyAgainstForTests` in `license-key-id.test.ts`.
    for (const trustedId of Object.keys(KEYS_BY_ID)) {
      const privKeyPath = path.join(process.cwd(), "keys", `tandem-${trustedId}.pem`);
      it.skipIf(!fs.existsSync(privKeyPath))(
        `verifies a license signed by the local private key for ${trustedId} using verifyLicense`,
        () => {
          const privateKey = fs.readFileSync(privKeyPath, "utf8");

          const metadata: LicenseMetadata = {
            id: crypto.randomUUID(),
            email: "prod@example.com",
            type: "personal",
            createdAt: new Date().toISOString(),
            expiresAt: null,
            version: "1.0",
            keyId: keyIdForPublicKey(crypto.createPublicKey(privateKey)),
          };

          const dataStr = canonicalize(metadata);
          const signature = crypto.sign(null, Buffer.from(dataStr), privateKey);

          const signedLicense: SignedLicense = {
            metadata,
            signature: signature.toString("hex"),
          };

          const base64License = Buffer.from(JSON.stringify(signedLicense)).toString("base64");

          // Explain the failure rather than surfacing a bare "bad signature". The
          // file is named after a trusted id, so reaching here with a mismatch
          // means it was renamed or overwritten by hand, not a fresh
          // `generate-keys.ts` run (that writes a new id's file, which this skips).
          let verified: LicenseMetadata;
          try {
            verified = verifyLicense(base64License);
          } catch (err) {
            throw new Error(
              `keys/tandem-${trustedId}.pem does not pair with the public key of that id ` +
                "shipped in src/server/license/public-key.ts. Its id is derived from the " +
                "public key, so this file was renamed or replaced by hand; restore it from " +
                "an offline copy (docs/licensing-operations.md §0).\n" +
                `Underlying: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          expect(verified.keyId).toBe(trustedId);
          expect(verified.email).toBe("prod@example.com");
        },
      );
    }
  });
});
