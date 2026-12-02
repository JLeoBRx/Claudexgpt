import type { ResearchSource } from '../repositories/index.js';

/**
 * Documented heuristic for "confiabilidade estimada" (0..1). It is an estimate, shown with its
 * rationale; it never replaces human judgement.
 */
const PRIMARY_DOMAIN = [
  /(^|\.)docs?\./,
  /(^|\.)developer(s)?\./,
  /(^|\.)learn\./,
  /(^|\.)platform\./,
  /\.gov(\.[a-z]{2})?$/,
  /\.edu(\.[a-z]{2})?$/,
  /(^|\.)(nodejs|python|postgresql|mozilla|w3|ietf|rust-lang|go)\.(org|dev)$/,
  /^github\.com$/,
  /(^|\.)(anthropic|openai|claude|chatgpt|microsoft|google|apple|aws\.amazon)\.com$/,
];
const LOW_QUALITY_DOMAIN = [/(^|\.)(pinterest|quora|answers\.yahoo)\./, /(^|\.)medium\.com$/, /blogspot\./];

export interface ReliabilityInput {
  claimedSources: ResearchSource[];
  verifiedSources: ResearchSource[];
  agentConfidence: number;
  flags: string[];
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function estimateReliability(input: ReliabilityInput): { score: number; notes: string } {
  const notes: string[] = [];
  let score = 0.35;
  const verifiedUrls = new Set(input.verifiedSources.map((s) => s.url));
  const verifiedDomains = new Set(input.verifiedSources.map((s) => domainOf(s.url)).filter(Boolean));
  const claimedDomains = new Set(input.claimedSources.map((s) => domainOf(s.url)).filter(Boolean));
  const allDomains = new Set([...verifiedDomains, ...claimedDomains]);

  if (verifiedDomains.size > 0) {
    const bonus = 0.25 * Math.min(1, verifiedDomains.size / 3);
    score += bonus;
    notes.push(`${verifiedDomains.size} domínio(s) efetivamente consultado(s) por ferramenta (+${bonus.toFixed(2)})`);
  }
  const independentClaimed = [...claimedDomains].filter((d) => !verifiedDomains.has(d)).length;
  if (independentClaimed > 0) {
    const bonus = 0.1 * Math.min(1, independentClaimed / 3);
    score += bonus;
    notes.push(`${independentClaimed} fonte(s) citada(s) pelo agente sem verificação por ferramenta (+${bonus.toFixed(2)})`);
  }
  const unverifiedClaims = input.claimedSources.filter((s) => !verifiedUrls.has(s.url)).length;
  if (input.verifiedSources.length > 0 && unverifiedClaims > 0) notes.push(`${unverifiedClaims} URL(s) citada(s) não aparecem entre as consultadas`);
  if ([...allDomains].some((d) => PRIMARY_DOMAIN.some((re) => re.test(d)))) {
    score += 0.15;
    notes.push('inclui fonte primária/oficial (+0.15)');
  }
  if ([...allDomains].length > 0 && [...allDomains].every((d) => LOW_QUALITY_DOMAIN.some((re) => re.test(d)))) {
    score -= 0.1;
    notes.push('apenas fontes de baixa qualidade (-0.10)');
  }
  const conf = Math.max(0, Math.min(1, input.agentConfidence));
  score += 0.1 * conf;
  notes.push(`confiança declarada pelo agente ${conf.toFixed(2)} (+${(0.1 * conf).toFixed(2)})`);
  if (allDomains.size === 0) {
    score -= 0.2;
    notes.push('sem fontes (-0.20)');
  }
  if (input.flags.length > 0) {
    score -= 0.25;
    notes.push(`conteúdo sinalizado: ${input.flags.join(', ')} (-0.25)`);
  }
  const clamped = Math.round(Math.max(0.05, Math.min(0.95, score)) * 100) / 100;
  return { score: clamped, notes: notes.join('; ') };
}
