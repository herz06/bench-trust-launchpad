/**
 * Token metadata: what each token's Metaplex metadata says and where its JSON
 * lives (docs/creator-withdrawal-model.md, Token creation, rule 5).
 *
 * - The program builds the on-chain name `TT <n>` and symbol `TT<n>` from the
 *   token number itself; these helpers build the same strings for the JSON and
 *   for checking the token afterwards.
 * - The JSON names no person, handle or wallet: name, symbol, description and
 *   the one image every token shares.
 * - The one exception to "the same strings": Bench's own trial tokens
 *   (../trial-tokens.ts). On-chain they are `TT <n>` like every token; the
 *   name and the description in their JSON say that they are test tokens.
 * - It lives on Arweave, never on Bench's own server: the program accepts only
 *   `https://arweave.net/` plus a 43-character Arweave id as the metadata URI,
 *   and `isPermanentMetadataUri` is the same rule.
 *
 * No secrets and no server state here: pure helpers and public constants.
 */
import { isTrialTokenNumber } from "../trial-tokens";

/** Token numbers the program accepts: Metaplex allows 10 characters of symbol, `TT` + 8 digits. */
export const MIN_TOKEN_NUMBER = 1;
export const MAX_TOKEN_NUMBER = 99_999_999;

/** Metaplex Token Metadata's limits, which every value here stays within. */
export const MAX_NAME_LENGTH = 32;
export const MAX_SYMBOL_LENGTH = 10;
export const MAX_URI_LENGTH = 200;

/** The gateway every metadata URI names; wallets and explorers read the JSON from here. */
export const ARWEAVE_GATEWAY = "https://arweave.net";
const URI_PREFIX = `${ARWEAVE_GATEWAY}/`;
/** An Arweave id: 32 bytes, base64url without padding. */
const ARWEAVE_ID = /^[A-Za-z0-9_-]{43}$/;

export const JSON_CONTENT_TYPE = "application/json";

/** Throws unless `number` is a token number the program accepts. */
export function assertTokenNumber(number: number): void {
  if (
    !Number.isSafeInteger(number) ||
    number < MIN_TOKEN_NUMBER ||
    number > MAX_TOKEN_NUMBER
  ) {
    throw new RangeError(
      `A token number is an integer from ${MIN_TOKEN_NUMBER} to ${MAX_TOKEN_NUMBER}`
    );
  }
}

/** `TT <n>`, as the program writes it on-chain. */
export function tokenName(number: number): string {
  assertTokenNumber(number);
  return `TT ${number}`;
}

/** `TT<n>`, as the program writes it on-chain. */
export function tokenSymbol(number: number): string {
  assertTokenNumber(number);
  return `TT${number}`;
}

/**
 * `Bench test token (TT <n>): not a real Bench token`: the name and the
 * description in the file of one of Bench's own trial tokens
 * (docs/creator-withdrawal-model.md, Token metadata, the one exception).
 */
export function trialTokenText(number: number): string {
  return `Bench test token (${tokenName(number)}): not a real Bench token`;
}

/** The JSON's name: the on-chain name `TT <n>`, or a trial token's own sentence. */
export function tokenFileName(number: number): string {
  return isTrialTokenNumber(number)
    ? trialTokenText(number)
    : tokenName(number);
}

/** `Bench Trust Token (TT <n>)`, the JSON's description; a trial token's own sentence for one of those. */
export function tokenDescription(number: number): string {
  return isTrialTokenNumber(number)
    ? trialTokenText(number)
    : `Bench Trust Token (${tokenName(number)})`;
}

/** Whether `id` has the form of an Arweave id (43 base64url characters). */
export function isArweaveId(id: string): boolean {
  return ARWEAVE_ID.test(id);
}

/**
 * The program's rule for a metadata URI: exactly `https://arweave.net/` and a
 * 43-character Arweave id, nothing before or after. The shared image's URI
 * follows the same rule.
 */
export function isPermanentMetadataUri(uri: string): boolean {
  return (
    uri.startsWith(URI_PREFIX) && isArweaveId(uri.slice(URI_PREFIX.length))
  );
}

/** The URI of an Arweave id, as the program accepts it. */
export function arweaveUri(id: string): string {
  if (!isArweaveId(id)) throw new Error("Not an Arweave id");
  return `${URI_PREFIX}${id}`;
}

/** The Arweave id in a permanent URI. */
export function arweaveIdOf(uri: string): string {
  if (!isPermanentMetadataUri(uri))
    throw new Error("Not a permanent Arweave URI");
  return uri.slice(URI_PREFIX.length);
}

/**
 * The exact JSON for token `number`, as uploaded and as read back:
 * `{"name":"TT 31","symbol":"TT31","description":"Bench Trust Token (TT 31)","image":"<imageUri>"}`,
 * with no whitespace. Key order and bytes are fixed, so the read-back compares
 * bytes. A trial token's name and description are `trialTokenText`; its
 * symbol is `TT<n>` like any token's.
 */
export function buildTokenMetadataJson(
  number: number,
  imageUri: string
): Uint8Array {
  if (!isPermanentMetadataUri(imageUri))
    throw new Error("The token image must be on Arweave");
  const json = JSON.stringify({
    name: tokenFileName(number),
    symbol: tokenSymbol(number),
    description: tokenDescription(number),
    image: imageUri,
  });
  return new TextEncoder().encode(json);
}

// ---------------------------------------------------------------- the shared image

export type TokenImage = {
  /** Where the image is: a permanent Arweave URI. */
  uri: string;
  /** SHA-256 of its bytes (hex), checked against the gateway before the first token. */
  sha256: string;
};

/** The clusters tokens are created on: env.ts's `Cluster`, which names mainnet too since 2026-11-30. */
export type TokenCluster = "localnet" | "devnet" | "mainnet";

/**
 * Where the token files go: the real Arweave, through Turbo
 * (`createTurboStorage`), or the fake storage for tests and local chains
 * (permanent-storage-fake.dev.ts). The image's URI depends on it, so every
 * `PermanentStorage` names its kind.
 */
export type TokenStorageKind = "arweave" | "fake";

/**
 * The placeholder (assets/token-image-placeholder.png, a plain grey square
 * from scripts/make-placeholder-image.mjs): every token on localnet and
 * devnet links it. Mainnet never does.
 */
export const PLACEHOLDER_IMAGE_SHA256 =
  "2b0ec2f56a0a9b4c53e39b051c21ec80e209684d83ec240d6c1f62bcd0a6899e";

/**
 * The final Bench image (assets/token-image.png: Bench's mark on a light
 * square, 1000 by 1000 pixels, the user's file of 2026-12-01). Every mainnet
 * token links it; like the placeholder it carries no number.
 */
export const TOKEN_IMAGE_SHA256 =
  "dce171efff3a259f2318c55bd5e1bb6823197a1121436323a505288d9cf0bc4c";

/**
 * The placeholder in the fake permanent storage, whose ids are the base64url
 * SHA-256 of the bytes. It has the form the program accepts, but nothing is
 * stored under it on the real Arweave.
 */
export const FAKE_STORAGE_IMAGE: TokenImage = {
  uri: "https://arweave.net/Kw7C9WoKm0xT45sFHCHsgOIJaE2D7CQNbB9ivNCmiZ4",
  sha256: PLACEHOLDER_IMAGE_SHA256,
};

/**
 * The placeholder on the real Arweave, as scripts/upload-token-image.ts
 * uploaded it on 2026-11-09 (signed by the devnet uploader key) and read it
 * back: the URI and SHA-256 it printed.
 */
const PLACEHOLDER_ON_ARWEAVE: TokenImage | null = {
  uri: "https://arweave.net/-4oRf4UKUHcff0bPX89062QuEb9c6BqMoYNR7WkwkG8",
  sha256: PLACEHOLDER_IMAGE_SHA256,
};

/**
 * The final image on the real Arweave, as scripts/upload-token-image.ts
 * uploaded it on 2026-12-01 (signed by the devnet uploader key, which has no
 * say over it since: the file is bound to its address) and read it back from
 * arweave.net about four minutes later: the URI and SHA-256 it printed.
 */
const TOKEN_IMAGE_ON_ARWEAVE: TokenImage = {
  uri: "https://arweave.net/D9yS4SfXeBqOrHIOYAhveJp3-aE3JC0e8P19AIbDMM8",
  sha256: TOKEN_IMAGE_SHA256,
};

/**
 * The image each cluster's tokens link on the real Arweave, or null where
 * none is set, in which case no token may be created there:
 * - localnet and devnet: the placeholder. Their tokens' files are compared
 *   byte for byte with what links it, so it stays theirs.
 * - mainnet: the final Bench image, since 2026-12-01.
 */
const ARWEAVE_IMAGES: Record<TokenCluster, TokenImage | null> = {
  localnet: PLACEHOLDER_ON_ARWEAVE,
  devnet: PLACEHOLDER_ON_ARWEAVE,
  mainnet: TOKEN_IMAGE_ON_ARWEAVE,
};

/**
 * The image tokens link on `cluster` with storage of `kind`, or null if none
 * is set, in which case no token may be created there. The fake storage
 * serves the placeholder under its own id (`FAKE_STORAGE_IMAGE`), on localnet
 * and on a devnet fork alike. Mainnet takes only the real Arweave and never
 * the placeholder: with the fake storage it has no image at all.
 */
export function tokenImageFor(
  cluster: TokenCluster,
  kind: TokenStorageKind
): TokenImage | null {
  if (cluster === "mainnet") {
    const image = kind === "arweave" ? ARWEAVE_IMAGES.mainnet : null;
    return image && image.sha256 !== PLACEHOLDER_IMAGE_SHA256 ? image : null;
  }
  if (kind === "fake") return FAKE_STORAGE_IMAGE;
  return ARWEAVE_IMAGES[cluster] ?? null;
}

export class TokenImageUnsetError extends Error {
  constructor(cluster: TokenCluster, kind: TokenStorageKind) {
    super(
      `No token image is set for ${cluster} with ${kind} storage, so no token may be created there`
    );
    this.name = "TokenImageUnsetError";
  }
}

/** `tokenImageFor`, throwing `TokenImageUnsetError` where none is set (mainnet with the fake storage). */
export function requireTokenImage(
  cluster: TokenCluster,
  kind: TokenStorageKind
): TokenImage {
  const image = tokenImageFor(cluster, kind);
  if (!image) throw new TokenImageUnsetError(cluster, kind);
  return image;
}
