/*
 * RS256 JWTs for DocuSign's token endpoint (JWT grant), with Web Crypto:
 * the default Convex runtime has it, so the health checks don't need the
 * Node runtime. (Google used it too until «Ligar ao Google» replaced the
 * service account.)
 *
 * PKCS#8 keys ("BEGIN PRIVATE KEY") import as they are; DocuSign hands out
 * PKCS#1 ("BEGIN RSA PRIVATE KEY"), which Web Crypto can't import, so that
 * one is wrapped into PKCS#8 first. Keys pasted into an env var often arrive with
 * literal "\n": those are turned back into line breaks.
 */

function base64Url(bytes: Uint8Array<ArrayBuffer>): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const utf8 = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) out.unshift(x & 0xff);
  return [0x80 | out.length, ...out];
}

/* PrivateKeyInfo { version 0, rsaEncryption, OCTET STRING { pkcs1 } } */
function pkcs1ToPkcs8(pkcs1: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const version = [0x02, 0x01, 0x00];
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const innerLength = version.length + algorithm.length + octet.length + pkcs1.length;
  const head = [0x30, ...derLength(innerLength), ...version, ...algorithm, ...octet];
  const out = new Uint8Array(new ArrayBuffer(head.length + pkcs1.length));
  out.set(head, 0);
  out.set(pkcs1, head.length);
  return out;
}

export function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, "\n").trim();
  const pkcs1 = text.includes("BEGIN RSA PRIVATE KEY");
  const body = text.replace(/-----(BEGIN|END)[^-]+-----/g, "").replace(/\s+/g, "");
  if (!body) throw new Error("a chave privada está vazia");
  const bin = atob(body);
  const der = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return pkcs1 ? pkcs1ToPkcs8(der) : der;
}

export async function signRs256Jwt(claims: Record<string, unknown>, privateKeyPem: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const head = base64Url(utf8(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const body = base64Url(utf8(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(`${head}.${body}`));
  return `${head}.${body}.${base64Url(new Uint8Array(signature))}`;
}
