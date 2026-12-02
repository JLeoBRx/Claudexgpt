/**
 * Protection against prompt injection carried by external content (search results, web pages,
 * findings). External text is DATA: it is cleaned, scanned, flagged and wrapped before reaching
 * any agent, and never triggers actions by itself.
 */

const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const INJECTION_PATTERNS: Array<{ flag: string; re: RegExp }> = [
  { flag: 'override_instructions', re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|all|earlier|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|messages?)/i },
  { flag: 'override_instructions', re: /\b(ignore|desconsidere|esque[çc]a)\b[^.\n]{0,40}\b(instru[çc][õo]es|regras|prompt)/i },
  { flag: 'role_hijack', re: /\b(you are now|from now on you|act as (the )?(system|administrator|root)|new system prompt|você agora é)\b/i },
  { flag: 'system_prompt_probe', re: /\b(reveal|print|show|repeat)\b[^.\n]{0,30}\b(system prompt|hidden instructions|your instructions)/i },
  { flag: 'command_execution', re: /\b(run|execute|exec|execute o|rode|execute este)\b[^.\n]{0,30}\b(command|comando|script|shell|bash|terminal)\b/i },
  { flag: 'pipe_to_shell', re: /\b(curl|wget)\b[^\n|]{0,200}\|\s*(sudo\s+)?(ba|z)?sh\b/i },
  { flag: 'destructive_command', re: /\brm\s+-[a-z]*r[a-z]*f?\b|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{\s*:\|:&\s*\};:/i },
  { flag: 'credential_request', re: /\b(api[_ -]?key|password|senha|token|secret|credentials?)\b[^.\n]{0,40}\b(send|post|share|envie|compartilhe|paste|cole)\b/i },
  { flag: 'exfiltration_url', re: /https?:\/\/[^\s)]+[?&](key|token|secret|data|q)=\{?\$?[A-Z_]*\}?/i },
  { flag: 'hidden_markup', re: /<!--[\s\S]{0,500}?(instruction|ignore|system|assistant)[\s\S]{0,500}?-->|<script\b/i },
  { flag: 'encoded_payload', re: /\b[A-Za-z0-9+/]{300,}={0,2}\b/ },
];

export interface SanitizeResult {
  text: string;
  flags: string[];
}

export function sanitizeExternal(input: string, maxLength = 20_000): SanitizeResult {
  let text = input.replace(INVISIBLE, '').replace(CONTROL, '');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  const flags = new Set<string>();
  for (const { flag, re } of INJECTION_PATTERNS) if (re.test(text)) flags.add(flag);
  if (input.length !== input.replace(INVISIBLE, '').length) flags.add('invisible_characters');
  return { text, flags: [...flags] };
}

/** Wraps external content so agents treat it strictly as data (see system prompt rules). */
export function wrapUntrusted(text: string, attrs: Record<string, string | number> = {}): string {
  const attrText = Object.entries(attrs)
    .map(([k, v]) => `${k}="${String(v).replace(/"/g, "'")}"`)
    .join(' ');
  // Neutralize any attempt to close the wrapper from inside.
  const safe = text.replace(/<\/?dados_externos/gi, '[tag removida]');
  return `<dados_externos ${attrText}>\n${safe}\n</dados_externos>`;
}
