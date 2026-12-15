// Arquivos do workspace do OpenClaw dentro do pod: sincronização com o dashboard, leitura (aba "OpenClaw"
// e tela de Skills), histórico versionado em git (um commit por execução) e lista de skills.
// Usado pelo adapter (index.js) e pelo plugin (dist/worker.js).
import { podExec, str } from "./k8s.js";

export const OC_HOME = "/home/node/.openclaw";
export const WORKSPACE = `${OC_HOME}/workspace`;
// Arquivos que o OpenClaw injeta no prompt (docs/concepts/system-prompt.md da imagem).
export const FILES = {
  soul: `${WORKSPACE}/SOUL.md`,         // persona e tom
  agents: `${WORKSPACE}/AGENTS.md`,     // regras de operação e de memória
  identity: `${WORKSPACE}/IDENTITY.md`, // nome, vibe, emoji
  user: `${WORKSPACE}/USER.md`,         // o que ele sabe de quem atende (limite próprio de 4.000 caracteres)
  memory: `${WORKSPACE}/MEMORY.md`,     // memória de longo prazo, curada pelo próprio OpenClaw
};
export const BOOTSTRAP = `${WORKSPACE}/BOOTSTRAP.md`; // ritual do 1º contato (pergunta nome/avatar): inútil em tarefas
export const DAILY_DIR = `${WORKSPACE}/memory`;      // memory/AAAA-MM-DD.md: notas diárias
export const SKILL_DIRS = [
  { dir: `${WORKSPACE}/skills`, origin: "workspace", label: "Criada pelo OpenClaw (workspace)" },
  { dir: `${OC_HOME}/skills`, origin: "managed", label: "Instalada (~/.openclaw/skills)" },
  { dir: "/app/skills", origin: "bundled", label: "OpenClaw (de fábrica)" },
];
export const LIMITS = { user: 4000, bootstrap: 20000 };
export const BLOCK_BEGIN = "<!-- paperclip:begin (gerenciado pelo dashboard do Paperclip; edite lá) -->";
export const BLOCK_END = "<!-- paperclip:end -->";

const HISTORY_DIR = `${OC_HOME}/.paperclip-history`;
const TRACKED = ["SOUL.md", "AGENTS.md", "IDENTITY.md", "USER.md", "MEMORY.md", "memory", "skills"];
const EXCLUDE = ["/memory/.dreams/", "/.paperclip/", "node_modules/", ".venv/", "__pycache__/", "*.paperclip-tmp", "*.lock"];
const GIT_ENV = `export GIT_DIR='${HISTORY_DIR}' GIT_WORK_TREE='${WORKSPACE}'; cd '${WORKSPACE}'`;

export async function historyCommit(name, author, message) {
  const safeAuthor = author.replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 60) || "OpenClaw";
  const script = `set -e; command -v git > /dev/null || { cat > /dev/null; echo nogit; exit 0; }; ${GIT_ENV}
[ -d "$GIT_DIR" ] || git init -q
printf '%s\\n' ${EXCLUDE.map((e) => `'${e}'`).join(" ")} > "$GIT_DIR/info/exclude"
set --; for p in ${TRACKED.map((p) => `'${p}'`).join(" ")}; do [ -e "$p" ] && set -- "$@" "$p"; done
[ "$#" -gt 0 ] || { cat > /dev/null; exit 0; }
git add -A -- "$@"
git ls-files -ci --exclude-standard -z | xargs -0 -r git rm -q --cached --
gc() { git -c user.name='${safeAuthor}' -c user.email=openclaw@paperclip.local -c commit.gpgsign=false commit -q --no-verify -F -; }
if git rev-parse -q --verify HEAD > /dev/null; then
  if git diff --cached --quiet; then cat > /dev/null; exit 0; fi
  gc
else
  cat > /dev/null; printf 'Estado inicial (primeira versão do histórico)' | gc
fi
git rev-parse --short HEAD`;
  return (await podExec(name, script, message)).trim();
}

// Troca atômica só se o conteúdo mudou. Caminho constante; conteúdo pelo stdin.
export const WRITE_IF_CHANGED = (f) => `set -e; F='${f}'; T="$F.paperclip-tmp"; mkdir -p "$(dirname "$F")"; cat > "$T";
if [ -f "$F" ] && [ "$(sha256sum < "$T")" = "$(sha256sum < "$F")" ]; then rm -f "$T"; else mv -f "$T" "$F"; echo changed; fi`;

export function readFile(name, path) {
  return podExec(name, `cat '${path}' 2>/dev/null || true`);
}

// AGENTS.md: o dashboard só controla um bloco no fim do arquivo; o resto (modelo do OpenClaw e o que ele
// mesmo aprender) fica intacto.
export function withManagedBlock(current, rules) {
  const text = current ?? "";
  const start = text.indexOf(BLOCK_BEGIN), end = text.indexOf(BLOCK_END);
  const base = start >= 0 && end > start ? (text.slice(0, start) + text.slice(end + BLOCK_END.length)).replace(/\n{3,}/g, "\n\n") : text;
  const trimmed = base.replace(/\s+$/, "");
  if (!rules) return trimmed ? `${trimmed}\n` : "";
  return `${trimmed ? `${trimmed}\n\n` : ""}${BLOCK_BEGIN}\n## Regras deste agente (Paperclip)\n\n${rules.trim()}\n${BLOCK_END}\n`;
}

function parseFrontmatter(text) {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0 || /^\s/.test(line)) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

export async function listPodSkills(name) {
  const script = SKILL_DIRS.map((s, i) => `[ -d '${s.dir}' ] && cd '${s.dir}' && find . -name SKILL.md -type f 2>/dev/null | while read -r f; do
  printf 'S ${i} %s %s ' "$f" "$(stat -c %Y "$f")"; head -c 1500 "$f" | base64 -w0; echo; done`).join("\n") + "\ntrue";
  const out = await podExec(name, script);
  const skills = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^S (\d) \.\/(.+)\/SKILL\.md (\d+) (\S*)$/);
    if (!m) continue;
    const src = SKILL_DIRS[Number(m[1])];
    const fm = parseFrontmatter(Buffer.from(m[4], "base64").toString("utf8"));
    const key = m[2].split("/").pop();
    skills.push({
      root: Number(m[1]), path: m[2], key, name: fm.name || key, description: fm.description || "",
      origin: src.origin, originLabel: src.label, bundled: src.origin === "bundled", modifiedAt: Number(m[3]) * 1000,
    });
  }
  const order = { workspace: 0, managed: 1, bundled: 2 };
  return skills.sort((a, b) => order[a.origin] - order[b.origin] || a.path.localeCompare(b.path));
}

// Estado completo para a aba "OpenClaw": arquivos, notas diárias, skills e histórico.
export async function readPodState(name, limit = 60) {
  const files = [...Object.values(FILES), BOOTSTRAP];
  const script = `for f in ${files.map((f) => `'${f}'`).join(" ")}; do if [ -f "$f" ]; then printf 'F %s %s ' "$f" "$(stat -c %Y "$f")"; base64 -w0 < "$f"; echo; fi; done
if [ -d '${DAILY_DIR}' ]; then ls -1 '${DAILY_DIR}' | grep -E '\\.md$' | sort -r | head -30 | while read -r d; do f='${DAILY_DIR}'/"$d"; printf 'D %s %s ' "$d" "$(stat -c %Y "$f")"; head -c 20000 "$f" | base64 -w0; echo; done; fi
if command -v git > /dev/null; then ${GIT_ENV}; [ -d "$GIT_DIR" ] && git log -n ${Number(limit) | 0} --date=iso-strict --pretty=format:'C %h%x09%ad%x09%an%x09%s' --shortstat 2>/dev/null; fi; echo`;
  const [out, skills] = await Promise.all([podExec(name, script), listPodSkills(name)]);
  const state = { files: {}, daily: [], skills, history: [], bootstrapPresent: false };
  let last = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("F ")) {
      const [, path, mtime, b64 = ""] = line.split(" ");
      if (path === BOOTSTRAP) { state.bootstrapPresent = true; continue; }
      const key = Object.keys(FILES).find((k) => FILES[k] === path);
      if (key) state.files[key] = { path, content: Buffer.from(b64, "base64").toString("utf8"), modifiedAt: Number(mtime) * 1000 };
    } else if (line.startsWith("D ")) {
      const [, file, mtime, b64 = ""] = line.split(" ");
      state.daily.push({ file, path: `${DAILY_DIR}/${file}`, content: Buffer.from(b64, "base64").toString("utf8"), modifiedAt: Number(mtime) * 1000 });
    } else if (line.startsWith("C ")) {
      const [hash, date, author, ...subject] = line.slice(2).split("\t");
      last = { hash, date, author, subject: subject.join("\t"), stat: "" };
      state.history.push(last);
    } else if (last && line.trim()) {
      last.stat = line.trim();
    }
  }
  for (const k of Object.keys(FILES)) if (!state.files[k]) state.files[k] = { path: FILES[k], content: null, modifiedAt: null };
  return state;
}

const SAFE_SKILL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){0,4}$/;
export async function readPodSkill(name, root, path) {
  const src = SKILL_DIRS[Number(root)];
  if (!src || !SAFE_SKILL.test(path) || path.split("/").includes("..")) throw new Error("caminho de skill inválido");
  return podExec(name, `head -c 200000 '${src.dir}/${path}/SKILL.md'`);
}

const SAFE_HASH = /^[0-9a-f]{7,40}$/;
export async function readHistoryCommit(name, hash) {
  if (!SAFE_HASH.test(hash)) throw new Error("commit inválido");
  return podExec(name, `${GIT_ENV}; git show --no-color --format='%h %ad %an%n%s%n' --date=iso-strict --stat --patch '${hash}' | head -c 300000`);
}

// Foto para o aviso de mudanças: conteúdo dos .md, notas diárias e hash de cada SKILL.md do workspace/instaladas.
export async function snapshot(name) {
  const files = Object.values(FILES);
  const script = [
    `for f in ${files.map((f) => `'${f}'`).join(" ")}; do if [ -f "$f" ]; then printf 'F %s ' "$f"; base64 -w0 < "$f"; echo; fi; done`,
    `if [ -d '${DAILY_DIR}' ]; then for f in '${DAILY_DIR}'/*.md; do [ -f "$f" ] && { printf 'F %s ' "$f"; base64 -w0 < "$f"; echo; }; done; fi`,
    ...SKILL_DIRS.filter((s) => s.origin !== "bundled").map((s) => `find '${s.dir}' -name SKILL.md -type f -exec sha256sum {} + 2>/dev/null | sed 's/^/S /' || true`),
  ].join("\n");
  const out = await podExec(name, script);
  const snap = { files: {}, skills: {} };
  for (const line of out.split("\n")) {
    if (line.startsWith("F ")) {
      const [, path, b64 = ""] = line.split(" ");
      snap.files[path] = Buffer.from(b64, "base64").toString("utf8");
    } else if (line.startsWith("S ")) {
      const m = line.match(/^S ([0-9a-f]{64}) {1,2}(.+)$/);
      if (m) snap.skills[m[2].replace(`${OC_HOME}/`, "").replace(/\/SKILL\.md$/, "")] = m[1];
    }
  }
  return snap;
}

// ---- Campos do dashboard -> arquivos do workspace (adapter antes da execução e plugin ao salvar) ----
function withNewline(text) { return text.endsWith("\n") ? text : `${text}\n`; }

// Campos do dashboard -> arquivos do workspace. Campo vazio = não mexe no arquivo do pod.
export async function syncFiles(name, config, log = async () => {}) {
  const changed = [];
  const soul = str(config.soul);
  if (soul && (await podExec(name, WRITE_IF_CHANGED(FILES.soul), withNewline(soul))).includes("changed")) {
    changed.push("SOUL.md"); await log("[openclaw-kubernetes] SOUL.md atualizado a partir do dashboard\n");
  }
  const identity = str(config.identity);
  if (identity && (await podExec(name, WRITE_IF_CHANGED(FILES.identity), withNewline(identity))).includes("changed")) {
    changed.push("IDENTITY.md"); await log("[openclaw-kubernetes] IDENTITY.md atualizado a partir do dashboard\n");
  }
  const rules = str(config.agentsRules);
  const agents = await readFile(name, FILES.agents);
  if (rules || agents.includes(BLOCK_BEGIN)) {
    const next = withManagedBlock(agents, rules);
    if (next && (await podExec(name, WRITE_IF_CHANGED(FILES.agents), next)).includes("changed")) {
      changed.push("AGENTS.md"); await log(`[openclaw-kubernetes] AGENTS.md: bloco do Paperclip ${rules ? "atualizado" : "removido"}\n`);
    }
  }
  const seed = str(config.userSeed);
  if (seed) {
    // Uma vez só: depois o próprio OpenClaw mantém o USER.md. A marca fica fora do histórico (.paperclip/).
    const out = await podExec(name, `set -e; M='${WORKSPACE}/.paperclip/user-seeded'; if [ -f "$M" ]; then cat > /dev/null; exit 0; fi
mkdir -p "$(dirname "$M")"; cat > '${FILES.user}.paperclip-tmp'; mv -f '${FILES.user}.paperclip-tmp' '${FILES.user}'; date -u > "$M"; echo seeded`, withNewline(seed));
    if (out.includes("seeded")) { changed.push("USER.md inicial"); await log("[openclaw-kubernetes] USER.md inicial gravado (a partir de agora o OpenClaw mantém)\n"); }
  }
  // BOOTSTRAP.md é o ritual do primeiro contato (pergunta nome e avatar ao usuário). Num agente de tarefas
  // ele nunca termina e é injetado em toda sessão: removemos (é o que o próprio ritual faz ao concluir).
  if ((await podExec(name, `if [ -f '${BOOTSTRAP}' ]; then rm -f '${BOOTSTRAP}'; echo removed; fi`)).includes("removed")) {
    changed.push("BOOTSTRAP.md removido"); await log("[openclaw-kubernetes] BOOTSTRAP.md removido (ritual de primeiro contato não se aplica a tarefas)\n");
  }
  return changed;
}
