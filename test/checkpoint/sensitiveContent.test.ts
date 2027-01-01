import { describe, expect, it } from "vitest";
import { SensitiveContent } from "../../src/checkpoint/sensitiveContent.ts";

const from = (path: string, content: string) => new SensitiveContent([{ path, content }]);

describe("SensitiveContent.secretIn", () => {
  it.each([
    ["an assigned password", "DB_PASSWORD=hunter2!", "connect({ pass: 'hunter2!' })"],
    ["a quoted value with a comment", 'export API_KEY="fake-1234" # prod', "key: fake-1234"],
    ["a YAML value", "client_secret: s3cr3t-value", "const s = 's3cr3t-value'"],
    ["a JSON value", '  "token": "ab12-cd34",', "Bearer ab12-cd34"],
    ["the password of a URL", "DB=postgres://app:pa55-word@db/app", "password = pa55-word"],
    ["a long random value under any name", "SENTRY=0123456789abcdef0123456789abcdef", "dsn 0123456789abcdef0123456789abcdef"],
    ["a line of a key", "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END KEY-----", "x MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"],
    ["the only line of a secret file", "hunter2!\n", "login hunter2!"],
    ["a value stored as UTF-16", "D\0B\0_\0K\0E\0Y\0=\0h\0u\0n\0t\0e\0r\x002\0!\0", "hunter2!"],
  ])("finds %s", (_, content, line) => {
    expect(from("secrets/a.txt", content).secretIn(line)).toBe("secrets/a.txt");
  });

  it.each([
    ["a port", "PORT=3000", "listen(3000)"],
    ["a mode", "NODE_ENV=production", "if (env === 'production')"],
    ["a plain word under a secret name", "AUTH_PROVIDER=google", "import google"],
    ["a URL without a password", "AUTH_URL=http://localhost:3000", "fetch('http://localhost:3000')"],
    ["a duration", "TOKEN_TTL=2592000", "ttl = 2592000"],
    ["a file path", "KEY_FILE=./certs/server1.key", "open('./certs/server1.key')"],
    ["an empty value", "API_KEY=", "API_KEY="],
  ])("does not take %s for a secret", (_, content, line) => {
    expect(from(".env", content).secretIn(line)).toBeUndefined();
  });

  it("does not take the code of a folder called secrets for secrets", () => {
    const code = 'import { readFile } from "../adapters/files2/index.ts";\nconst x = {\n  apiKey: process.env.API_KEY1,\n};\n';
    const content = from("src/secrets/manager.ts", code);
    for (const line of code.split("\n")) expect(content.secretIn(line)).toBeUndefined();
  });
});

describe("SensitiveContent.secretIn, wherever the secret is written", () => {
  const HEX = "0123456789abcdef0123456789abcdef";
  const PEM = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
  const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le").toString("utf8");
  it.each([
    ["a value inside a URL", ".env", `SENTRY=${HEX}`, `fetch("https://x.io/${HEX}")`],
    ["a value after a prefix", ".env", `SENTRY=${HEX}`, `id = "prod_${HEX}"`],
    ["a value that is part of a URL", ".env", `HOOK=https://hooks.example.com/${HEX}/a`, `const id = "${HEX}"`],
    ["a key with escaped line ends", "server.key", `-----BEGIN KEY-----\n${PEM}\n-----END KEY-----`, `"-----BEGIN KEY-----\\n${PEM}\\n"`],
    ["a key whose original has escaped line ends", ".env", `PEM="-----BEGIN KEY-----\\n${PEM}\\n"`, PEM],
    ["UTF-16 with a byte order mark", ".env", utf16("DB_PASSWORD=hunter2!x\r\n"), "hunter2!x"],
    ["a YAML list item", "secrets/a.yaml", "users:\n  - password: hunter2!x\n", "hunter2!x"],
    ["one-line JSON", "secrets/a.json", '{"user":"app","password":"hunter2!x"}', "hunter2!x"],
    ["a connection string", ".env", "DB=Server=db;Password=hunter2!x;Port=1", "hunter2!x"],
    ["a commented assignment", ".env", "A=1\n#DB_PASSWORD=hunter2!x", "hunter2!x"],
    ["a value that starts with $", ".env", "DB_PASSWORD=$ecr3t!pass\nA=1", "$ecr3t!pass"],
    ["a random string in code", "src/secrets/m.ts", `const k = "${HEX}";`, `use(${HEX})`],
    ["a password in code", "src/secrets/m.ts", 'const db = { password: "hunter2!x" };', "hunter2!x"],
    ["a long key made only of letters", ".env", "API_KEY=qwhzkfjvmxbtrnpdlscg\nA=1", "qwhzkfjvmxbtrnpdlscg"],
    ["a long password made only of letters in code", "secrets/mail.ts", 'password: "abcdefghijklmnop"', "abcdefghijklmnop"],
    ["base64 that ends in ==, alone in its file", "secrets/token", "c2VjcmV0dG9rZW4xMjM0NQ==\n", 'const t = "c2VjcmV0dG9rZW4xMjM0NQ==";'],
    ["base64 that ends in =, in a list", "secrets/tokens", "first\n- q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=\n", "x(q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=)"],
    ["a password in Go", "secrets/a.go", 'password := "hunter2!x"', "hunter2!x"],
    ["a password in PHP", "secrets/a.php", "'password' => 'hunter2!x',", "hunter2!x"],
    ["a password with a type", "secrets/a.ts", 'const password: string = "hunter2!x";', "hunter2!x"],
    ["a PowerShell variable", "secrets/a.ps1", '$env:DB_PASSWORD = "hunter2!x"\n$a = 1', "hunter2!x"],
    ["a password in a script", "secrets/env.sh", "#!/bin/sh\nexport DB_PASSWORD=hunter2!x", "hunter2!x"],
  ])("finds %s", (_, path, content, line) => expect(from(path, content).secretIn(line)).toBe(path));

  it.each(["hunter2!x", HEX])("finds %s in a very long line, wherever it is", (secret) => {
    for (const before of [0, 300, 339, 341, 345, 400, 800]) {
      const json = `{"pad":"${"lorem ipsum ".repeat(before)}","password":"${secret}","more":"${"dolor sit ".repeat(800)}"}`;
      expect(from("secrets/c.json", json).secretIn(`x = "${secret}"`)).toBe("secrets/c.json");
    }
  });

  const same = (text: string) => [text, text] as const;
  it.each([
    ["a variable name", ".env.example", "AUTH0_ISSUER_BASE_URL=\nPORT=1", "process.env.AUTH0_ISSUER_BASE_URL"],
    ["the name of an empty variable in lower case", ".env", "aws_secret_access_key_v2=\nPORT=1", "env.aws_secret_access_key_v2"],
    ["a relative path", ".env", "TLS_KEY_FILE=certs/server.key\nPORT=1", "open('certs/server.key')"],
    ["an absolute path", ".env", "KEY_FILE=/etc/ssl/server1.key\nPORT=1", "open('/etc/ssl/server1.key')"],
    ["a long path", ".env", "LOG_PATH=/var/www/MyApp2/logs/current\nPORT=1", "cd /var/www/MyApp2/logs/current"],
    ["a versioned URL", ".env", "API_URL=https://example.com/api/v2/PublicOrders\nPORT=1", "https://example.com/api/v2/PublicOrders"],
    ["a provider", ".env", "AUTH_PROVIDER=next-auth\nPORT=1", 'import NextAuth from "next-auth"'],
    ["a host", ".env", "AUTH_HOST=localhost:3000\nPORT=1", "localhost:3000"],
    ["a bucket", ".env", "S3_BUCKET=company-assets-eu-west-1\nPORT=1", "company-assets-eu-west-1"],
    ["a model", ".env", "MODEL=claude-sonnet-4-20250514\nPORT=1", "claude-sonnet-4-20250514"],
    ["a reference", ".env", "API_KEY=${OTHER_KEY1}\nPORT=1", "echo ${OTHER_KEY1}"],
    ["a relative path under a secret name", ".env", "TLS_KEY=certs/server.key\nPORT=1", "open('certs/server.key')"],
    ["plain words under a name like auth", ".env", "AUTH_STRATEGY=next-auth\nPORT=1", 'import NextAuth from "next-auth"'],
    ["the name of a token in code", "src/secrets/m.ts", 'const tokenKey = "access_token";', 'get("access_token")'],
    ["an algorithm in code", "src/secrets/m.ts", 'const a = { key: "sha-256" };', 'createHash("sha-256")'],
    ["a key of a list in code", "src/secrets/m.tsx", '<li key="item-1">', 'id="item-1"'],
    ["the name of a variable in code", "src/secrets/m.ts", 'const a = { token: "GITHUB_TOKEN_V2" };', "env.GITHUB_TOKEN_V2"],
    ["a mask in code", "src/secrets/m.ts", 'const a = { password: "********" };', "/********/"],
    ["a label in code", "src/secrets/m.ts", 'const a = { passwordLabel: "Contrase\u00f1a" };', "Contrase\u00f1a"],
    ["a template in code", "src/secrets/m.ts", "const a = { secret: `${env}/db1` };", "`${env}/db1`"],
    ["a message in code", "src/secrets/m.ts", 'const e = { password: "Use 8 letters" };', 'say("Use 8 letters")'],
    ["a shared import", "src/secrets/m.ts", ...same('import { x } from "../components/Oauth2Button/index";')],
    ["an identifier", "src/secrets/m.ts", ...same("createSecretsManagerV2Client();")],
  ])("does not take %s for a secret", (_, path, content, line) => expect(from(path, content).secretIn(line)).toBeUndefined());

  it("reads very long lines, on either side, in little time", () => {
    const long = "0aAb".repeat(2_000_000);
    const start = performance.now();
    expect(from(".env", "API_KEY=FAKE-key-1").secretIn(`${long}FAKE-key-1`)).toBe(".env");
    expect(from(".env", `A=x${" ".repeat(100_000)}y`).secretIn("x")).toBeUndefined();
    expect(from("a.key", long).secretIn(long)).toBe("a.key");
    const many = from(".env", Array.from({ length: 3000 }, (_, i) => `KEY_${i}=value-${i}-abc`).join("\n"));
    for (let i = 0; i < 100_000; i++) many.secretIn("const value = compute(value, 12);");
    expect(performance.now() - start).toBeLessThan(8000);
  });
});

describe("SensitiveContent.copyOf", () => {
  const env = "HOST=db.internal\nUSER=app\nMODE=blue\nZONE=north\n";

  it("recognizes a copy with edited, added and reordered lines, whatever its line ends", () => {
    expect(from(".env", env).copyOf("ZONE=north\r\nUSER=app\r\nMODE=green\r\nNEW=1234\r\n".split("\n"))).toBe(".env");
  });

  it("does not take a file that shares a few lines for a copy", () => {
    expect(from(".env", env).copyOf(["USER=app", "one()", "two()", "three()"])).toBeUndefined();
  });

  it("does not take code that shares its imports with a file of a folder called secrets for a copy", () => {
    const imports = 'import a from "a";\nimport b from "b";\n';
    const manager = from("src/secrets/manager.ts", `${imports}one();\ntwo();\nthree();\nfour();\n`);
    expect(manager.copyOf(`${imports}other();`.split("\n"))).toBeUndefined();
    expect(manager.copyOf(`${imports}one();\ntwo();\nother();`.split("\n"))).toBe("src/secrets/manager.ts");
  });

  it("does not take a small file that shares the frame of its format for a copy", () => {
    const secret = from("secrets/db.yaml", "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\ndata:\n  password: aHVudGVyMg==\n");
    expect(secret.copyOf("apiVersion: v1\nkind: Namespace\nmetadata:\n  name: shop\n".split("\n"))).toBeUndefined();
  });

  it("recognizes a binary copy with an edited part", () => {
    const parts = Array.from({ length: 10 }, (_, i) => String.fromCharCode(200 + i).repeat(64));
    const edited = [...parts.slice(0, 7), "z".repeat(64), ...parts.slice(8)];
    expect(from("app.p12", parts.join("")).copyOf([edited.join("")])).toBe("app.p12");
  });

  it("ignores empty files and blank lines", () => {
    expect(from(".env", "\n\n").copyOf(["", ""])).toBeUndefined();
  });
});
