/** Recognizes the content of sensitive files in other files, edited or not, so that it never reaches a reviewer model. */

/** Files under a `secrets` folder may be code: only its strings can be secrets. */
const SOURCE_FILE = /\.([cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kts?|swift|dart|cs|c|cc|cpp|h|hpp|php|scala|sql|css|html?|md)$/i;

const MIN_SECRET = 6;
/** Original lines above this are read by pieces, so that no pattern runs over megabytes. */
const MAX_LINE = 4096;
/** How much two pieces share, so that a secret cut at the end of one is whole in the next. */
const OVERLAP = 1024;
const PIECE = 64;

/** `name = value` or `"name": "value"`, as many as a line holds: env files, YAML, JSON and connection strings. */
const PAIR = /([\w.-]{1,100})["']?[ \t]{0,20}[:=][ \t]{0,20}(?:"([^"]*)"|'([^']*)'|([^\s,;{}"']+))/g;
/** A line that is only an assignment: its value may hold spaces and any character. */
const ASSIGNMENT = /^(?:export |set )?["']?([\w.-]{1,100})["']?[ \t]{0,20}[:=][ \t]{0,20}(.*)$/i;
/** Encoded data that ends in padding, which is not `NAME=` with an empty value: those names do not mix cases and digits. */
const isPaddedBase64 = (line: string) =>
  /^[A-Za-z0-9+/_-]{14,}={1,2}$/.test(line) && (line.endsWith("==") || (line.length % 4 === 0 && /[a-z]/.test(line) && /[A-Z]/.test(line) && /[\d+/]/.test(line)));
const URL_PASSWORD = /:\/\/[^/\s:@]{0,200}:([^@\s/]{1,500})@/;

/** A string in code, assigned to a name that may have a type: `a = ""`, `a: ""`, `a := ""`, `"a" => ""`, `a: string = ""`. */
const STRING_PAIR = /([\w.-]{1,100})["']?(?:[ \t]{0,5}:[ \t]{0,5}\w{1,30})?[ \t]{0,20}(?::=|=>|[:=])[ \t]{0,20}(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;

const SECRET_NAME = /pass|pwd|secret|token|key|auth|cred|salt/i;
const PASSWORD_NAME = /pass|pwd|secret|token/i;
/** In code, a plain "key" is mostly the key of a list or a map. */
const SECRET_NAME_IN_CODE = /pass|pwd|secret|token|cred|(api|access|account|private|master|encrypt\w*|sign\w*)[_-]?key/i;
/** AUTH_PROVIDER, KEY_FILE, TOKEN_TTL…: about a secret, but not one. */
const ABOUT_A_SECRET = /(file|path|dir|url|uri|host|port|provider|ttl|name|id|method|type|mode|enabled|expir\w*|expires_?in|issuer|domain|alg\w*|region|size|length|count|version|label|message|error|hint|text|placeholder|field)$/i;

/** Values that ordinary code repeats: plain words and paths, numbers, URLs and references to a value set elsewhere. */
function isOrdinary(value: string): boolean {
  return (
    value.length < MIN_SECRET ||
    /^[a-z]{1,11}$/i.test(value) ||
    /^\d{1,9}$/.test(value) ||
    /^[a-z][a-z+.-]{0,20}:\/\//i.test(value) ||
    /^(~|\.{1,2})?(\/[\w.-]+)+$/.test(value) ||
    /^[\w-]+(\/[\w.-]+)*\/[\w-]+\.[a-z]{1,5}$/i.test(value) ||
    /^(\$\w+|\$?\{+[^{}]*\}+|\$\(.*\)|<.*>|%\w+%)$/.test(value)
  );
}

/** Words such as "next-auth" or "user.name". A longer run of letters is no word, but may be a key. */
const isWords = (value: string) => /^[a-z]{1,15}([-._:/][a-z]{1,15})*$/i.test(value);
/** Strings that code gives to names such as "token" without being one: messages, templates, masks and names of variables. */
const isOrdinaryInCode = (value: string) => isOrdinary(value) || isWords(value) || /\s|\$\{/.test(value) || !/[a-z\d]/i.test(value) || /^[A-Z][A-Z\d]*(_[A-Z\d]+)+$/.test(value);

/** Keys, hashes and encoded data switch between letters and digits all the time; names, paths and versions rarely do. */
function isRandomLooking(run: string): boolean {
  return run.length >= 20 && (run.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0) >= 3;
}

/** The random-looking runs of a text. A slash ends a run unless the whole text is encoded data, which may hold some. */
function randomRuns(text: string): string[] {
  if (text.length <= OVERLAP && /^[A-Za-z0-9+/=_-]+$/.test(text) && isRandomLooking(text) && !/^\/|\/.*[-_.]|[-_.].*\//.test(text)) return [text.replace(/=+$/, "")];
  return text.split(/\\[nrt]|[^A-Za-z0-9+_-]+/).filter(isRandomLooking);
}

/** A value without its quotes, its final comma or semicolon and its comment. */
function plainValue(raw: string): string {
  const quoted = /^(?:"([^"]*)"|'([^']*)')/.exec(raw);
  if (quoted) return quoted[1] ?? quoted[2]!;
  const comment = raw.search(/\s#/);
  return (comment === -1 ? raw : raw.slice(0, comment)).trim().replace(/[,;]$/, "");
}

/** UTF-16 text, as PowerShell writes it, is compared as if it were plain text, without its byte order mark. */
const plainLine = (line: string) => line.replaceAll("\0", "").replace(/^[\uFEFF\uFFFD]+/, "").trim();

function pieces(line: string, size: number, step = size): string[] {
  if (line.length <= size) return line ? [line] : [];
  const found: string[] = [];
  for (let at = 0; at < line.length; at += step) found.push(line.slice(at, at + size));
  return found;
}

/**
 * What a file is made of, to compare it with others. Long lines count by pieces, as binary content has few line ends.
 * Lines like "});" or "metadata:" say nothing about where they are from.
 */
function parts(lines: string[]): Set<string> {
  return new Set(lines.flatMap((line) => pieces(plainLine(line), PIECE)).filter((part) => part.length >= 4 && !/^[\w"'. -]{1,60}:$/.test(part)));
}

/** Finds any of many strings inside a text in one pass, whatever is written around them. */
class Finder {
  private readonly byStart = new Map<string, string[]>();
  private readonly paths = new Map<string, string>();
  /** Marks the first characters of each string, to skip most positions without building a substring. */
  private readonly starts = new Uint8Array(1 << 16);

  add(secret: string, path: string): void {
    if (this.paths.has(secret)) return;
    this.paths.set(secret, path);
    const start = secret.slice(0, MIN_SECRET);
    this.byStart.set(start, [...(this.byStart.get(start) ?? []), secret]);
    this.starts[Finder.hash(secret, 0)] = 1;
  }

  private static hash(text: string, at: number): number {
    return ((text.charCodeAt(at) << 10) ^ (text.charCodeAt(at + 1) << 5) ^ text.charCodeAt(at + 2)) & 0xffff;
  }

  find(text: string): string | undefined {
    if (!this.paths.size) return undefined;
    for (let at = 0; at + MIN_SECRET <= text.length; at++) {
      if (!this.starts[Finder.hash(text, at)]) continue;
      const secret = this.byStart.get(text.slice(at, at + MIN_SECRET))?.find((candidate) => text.startsWith(candidate, at));
      if (secret) return this.paths.get(secret);
    }
    return undefined;
  }
}

export class SensitiveContent {
  private readonly originals: { path: string; source: boolean; size: number }[] = [];
  /** Which originals hold each part. */
  private readonly byPart = new Map<string, number[]>();
  private readonly secrets = new Finder();

  constructor(files: { path: string; content: string }[]) {
    for (const { path, content } of files) {
      const lines = content.split("\n");
      const own = parts(lines);
      const source = SOURCE_FILE.test(path);
      const index = this.originals.push({ path, source, size: own.size }) - 1;
      for (const part of own) {
        const holders = this.byPart.get(part);
        if (holders) holders.push(index);
        else this.byPart.set(part, [index]);
      }
      for (const secret of source ? secretsOfCode(lines) : secretsOfData(lines)) this.secrets.add(secret, path);
    }
  }

  /**
   * The sensitive file that at least half of these lines come from: an edited copy. Code must also hold half of the
   * original, because two code files share imports and other common lines. One line in common is never enough.
   */
  copyOf(lines: string[]): string | undefined {
    if (!this.originals.length) return undefined;
    const own = parts(lines);
    const shared = new Map<number, number>();
    for (const part of own) for (const index of this.byPart.get(part) ?? []) shared.set(index, (shared.get(index) ?? 0) + 1);
    for (const [index, count] of shared) {
      const { path, source, size } = this.originals[index]!;
      if (count >= 2 && count * 2 >= own.size && (!source || count * 2 >= size)) return path;
    }
    return undefined;
  }

  /** The sensitive file whose secret this line holds. */
  secretIn(line: string): string | undefined {
    return this.secrets.find(line.includes("\0") ? line.replaceAll("\0", "") : line);
  }
}

function secretsOfCode(lines: string[]): string[] {
  const secrets: string[] = [];
  for (const line of lines.flatMap((whole) => pieces(plainLine(whole), MAX_LINE, MAX_LINE - OVERLAP))) {
    for (const [, , text] of line.matchAll(/(["'`])([^"'`]{20,})\1/g)) secrets.push(...randomRuns(text!));
    for (const [, name, double, single, template] of line.matchAll(STRING_PAIR)) {
      const value = double ?? single ?? template!;
      if (SECRET_NAME_IN_CODE.test(name!) && !ABOUT_A_SECRET.test(name!) && !isOrdinaryInCode(value)) secrets.push(value);
    }
  }
  return secrets;
}

function secretsOfData(content: string[]): string[] {
  const secrets: string[] = [];
  // A comment or a list item may hold an assignment like any other line.
  const lines = content.map((line) => plainLine(line).replace(/^(?:(?:#|\/\/|;|-) *)+(?=[\w"'{$])/, "").replace(/^\$env:/i, "")).filter(Boolean);
  const add = (name: string, value: string) => {
    secrets.push(...randomRuns(value));
    if (SECRET_NAME.test(name) && !ABOUT_A_SECRET.test(name) && !isOrdinary(value) && (PASSWORD_NAME.test(name) || !isWords(value))) secrets.push(value);
    const password = URL_PASSWORD.exec(value)?.[1];
    if (password && !isOrdinary(password)) secrets.push(password);
  };
  const addPairs = (text: string) => {
    if (!/[:=]/.test(text)) return;
    for (const [, name, double, single, bare] of text.matchAll(PAIR)) add(name!, double ?? single ?? bare!);
  };
  for (const line of lines) {
    if (line.length > MAX_LINE) {
      for (const piece of pieces(line, PIECE)) if (isRandomLooking(piece)) secrets.push(piece);
      for (const piece of pieces(line, MAX_LINE, MAX_LINE - OVERLAP)) {
        addPairs(piece);
        for (const run of randomRuns(piece)) if (run.length <= OVERLAP) secrets.push(run);
      }
      continue;
    }
    if (isPaddedBase64(line)) {
      secrets.push(line.replace(/=+$/, ""));
      continue;
    }
    const assignment = ASSIGNMENT.exec(line);
    if (assignment) add(assignment[1]!, plainValue(assignment[2]!));
    addPairs(line);
    // A line of a key, or of a list of tokens.
    if (!assignment) secrets.push(...randomRuns(line));
    if (!assignment && lines.length === 1 && !/\s/.test(line) && !isOrdinary(line)) secrets.push(line);
  }
  return secrets;
}
