import { regions, type Region } from "./node-region-data";
export type { Region } from "./node-region-data";

export interface NodeDescription {
  readonly region: Region | null;
  readonly displayName: string;
}

const byCode = new Map(regions.map((region) => [region.code, region]));
const names = new Map<string, Region>();
const codes = new Map(byCode);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
for (const region of regions) {
  for (const name of [region.nameZh, region.nameEn, ...region.aliases]) {
    if (/^[A-Z]{2,3}$/.test(name)) codes.set(name, region);
    else names.set(name.toLowerCase(), region);
  }
}
const namePattern = new RegExp(
  [...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) =>
      /[a-z]/i.test(name)
        ? `(?<![a-z])${escape(name)}(?![a-z])`
        : escape(name),
    )
    .join("|"),
  "giu",
);
const codePattern = new RegExp(
  `(?<![\\p{L}\\p{N}])(${[...codes.keys()].join("|")})(?:\\d+)?(?![\\p{L}\\p{N}])`,
  "gu",
);
const flagPattern = /[\u{1f1e6}-\u{1f1ff}]{2}/gu;
const flagCode = (flag: string) =>
  Array.from(flag, (letter) =>
    String.fromCharCode(letter.codePointAt(0)! - 0x1f1e6 + 65),
  ).join("");

export function describeNode(name: string): NodeDescription {
  // Importers synthesize this name when a share link has no public label.
  if (/^(?:shadowsocks|trojan|vless|vmess|hysteria2|tuic) · \S+$/.test(name))
    return { region: null, displayName: name };
  // Mask address tokens without joining adjacent words or resolving any host.
  const text = name.replace(/[^\s()[\]{}<>，、|→·]+/gu, (token) =>
    /[.:/@]/.test(token) && !/^(?:[A-Z]\.){2,}$/.test(token)
      ? " ".repeat(token.length)
      : token,
  );
  const matches: { start: number; end: number; region: Region }[] = [];
  for (const match of text.matchAll(namePattern))
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      region: names.get(match[0].toLowerCase())!,
    });
  for (const match of text.matchAll(codePattern))
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      region: codes.get(match[1])!,
    });
  for (const match of text.matchAll(flagPattern)) {
    const region = byCode.get(flagCode(match[0]));
    if (region)
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        region,
      });
  }
  const accepted: typeof matches = [];
  for (const match of matches.sort((a, b) => (b.end - b.start) - (a.end - a.start)))
    if (
      !accepted.some((other) => match.start < other.end && other.start < match.end)
    )
      accepted.push(match);
  const found = new Set(accepted.map((match) => match.region));
  const region = found.size === 1 ? [...found][0] : null;
  const displayName = region
    ? name
        .replace(flagPattern, (flag) => flagCode(flag) === region.code ? "" : flag)
        .trim()
    : name;
  return { region, displayName: displayName || region?.nameZh || name };
}

export function matchesRegion(region: Region | null, query: string): boolean {
  if (!region) return query === "地区未知";
  if (region.code.toLowerCase() === query) return true;
  return [region.nameZh, region.nameEn, ...region.aliases].some((name) =>
    /^[A-Z]{2,3}$/.test(name)
      ? name.toLowerCase() === query
      : name.toLowerCase().includes(query),
  );
}
