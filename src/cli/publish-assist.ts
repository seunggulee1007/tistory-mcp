// npm run publish-assist -- [--draft <sequence>] [--visibility private|protected|public] [--thumbnail <image>] [--check]
//
// 티스토리가 발행에 캡차를 요구할 때(글쓰기 페이지의 needCaptcha: true) 쓰는 반자동 발행.
// 저장된 로그인으로 브라우저 창을 띄우고, 임시저장 글을 편집기에 불러와 발행 창을 열고 공개 범위까지 고른다.
// 캡차와 마지막 발행 버튼은 사람이 직접 누른다. 이 도구는 그 버튼을 누르지 않는다.
// 발행되면 API 로 새 글을 찾아 마지막 줄에 `RESULT {"id":…,"entryUrl":…}` 를 찍고 창을 닫는다.
// --check: 창을 띄우지 않고(headless) 발행 창까지만 열어 본 뒤 닫는다. 무엇도 발행하거나 저장하지 않는다.
import { existsSync } from "node:fs";
import { loadConfig } from "../config.js";
import { createClient } from "../client.js";
import { abExec, closeBrowser, uniqueSession } from "../browser.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// 티스토리 API 가 잠깐 "fetch failed" 를 낼 때가 있다. 네트워크 오류만 몇 번 다시 시도한다.
async function retry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : String(e))) throw e;
      await sleep(2000 * i);
    }
  }
}
const LABEL = { private: "비공개", protected: "공개(보호)", public: "공개" } as const;
type Visibility = keyof typeof LABEL;
const WAIT_MS = 15 * 60_000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const visibility = (arg("--visibility") ?? "private") as Visibility;
if (!(visibility in LABEL)) throw new Error(`--visibility 는 private, protected, public 중 하나여야 합니다: ${visibility}`);
const wantSeq = arg("--draft");
const check = process.argv.includes("--check");
const thumbnail = arg("--thumbnail");
if (thumbnail && !existsSync(thumbnail)) throw new Error(`--thumbnail 파일이 없습니다: ${thumbnail}`);

const session = uniqueSession("tistory-publish-assist");
const ab = (args: string[], state?: string) => abExec(session, args, state ? { state } : {});
// agent-browser 는 eval 결과를 JSON 으로 찍는다. 문자열로 돌려준 JSON 은 한 번 더 푼다.
function js<T>(code: string): T {
  const v = JSON.parse(ab(["eval", code]).trim());
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
}

let closed = false;
function closeOnce(): void {
  if (closed) return;
  closed = true;
  closeBrowser(session);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    closeOnce();
    process.exit(130);
  });
}

async function main(): Promise<void> {
  const { stateFile } = loadConfig();
  const client = createClient();
  const B = `https://${await retry(() => client.blog())}.tistory.com/manage`;

  const drafts = await retry(() => client.listDrafts());
  if (!drafts.length) throw new Error("임시저장 글이 없습니다");
  const index = wantSeq ? drafts.findIndex((d) => String(d.sequence) === wantSeq) : 0;
  const draft = drafts[index];
  if (!draft) throw new Error(`임시저장 ${wantSeq} 번을 찾지 못했습니다`);
  console.log(`임시저장 ${draft.sequence}번: ${draft.title}`);

  const before = new Set((await retry(() => client.listPosts({ keyword: draft.title }))).items.map((p) => String(p.id)));

  // 편집기는 자동 저장된 글이 있으면 열자마자 "이어서 작성하시겠습니까?" 를 묻고, 그동안 명령이 실패한다.
  // 그 확인창은 거절한다. 불러올 글은 아래에서 임시저장으로 정한다.
  const isDialog = (e: unknown) => /dialog/i.test(e instanceof Error ? e.message : String(e));
  // 브라우저 데몬은 명령을 받고도 답을 놓칠 때가 있다(os error 35, "it may or may not have run").
  // 그때는 다시 보내지 않고 잠시 기다린다. 실제로 어디까지 됐는지는 뒤의 주소 확인이 본다.
  const lostReply = (e: unknown) => /os error 35|no response came back/i.test(e instanceof Error ? e.message : String(e));
  async function send(args: string[], state?: string): Promise<void> {
    try {
      ab(args, state);
    } catch (e) {
      if (isDialog(e)) ab(["dialog", "dismiss"]);
      else if (lostReply(e)) await sleep(4000);
      else throw e;
    }
  }
  // 창(데몬)을 먼저 빈 페이지로 띄우고, 그다음에 글쓰기 화면으로 간다.
  await send([...(check ? [] : ["--headed"]), "open", "about:blank"], stateFile);
  await send(["open", `${B}/newpost`]);
  // 'load' 는 느린 광고·추적 스크립트 하나 때문에 25초를 넘길 때가 있다. 그건 넘기고, 편집기 버튼이 생겼는지로 판단한다.
  try {
    await send(["wait", "--load", "load"]);
  } catch (e) {
    if (!/Timed out/i.test(e instanceof Error ? e.message : String(e))) throw e;
  }
  const editorReady = () => {
    try {
      return js<boolean>(`JSON.stringify(!!document.querySelector("button[aria-label*='임시저장'], .btn-draft, a.link_info") || [...document.querySelectorAll("button")].some(b => /임시저장/.test(b.getAttribute("aria-label") ?? b.innerText)))`);
    } catch (e) {
      if (isDialog(e)) ab(["dialog", "dismiss"]);
      return false;
    }
  };
  for (let i = 0; i < 60 && !editorReady(); i++) await sleep(1000);
  await sleep(1000);
  await send(["get", "url"]); // 늦게 뜬 확인창이 있으면 여기서 거절된다
  if (!ab(["get", "url"]).includes("/manage/newpost")) throw new Error("글쓰기 화면이 열리지 않았습니다 (로그인 만료일 수 있습니다: npm run login)");

  ab(["find", "role", "button", "click", "--name", "임시저장 개수"]);
  // 목록은 API 와 같은 순서(최신 먼저)다. 개수와 그 자리의 제목이 맞을 때만 누른다.
  // 목록은 버튼을 누른 뒤 서버에서 받아 오므로, 느릴 때는 몇 초 걸린다. 개수가 맞을 때까지(최대 20초) 기다린다.
  const readTitles = () => js<string[]>(`JSON.stringify([...document.querySelectorAll("a.link_info")].map(a => a.innerText.trim()))`);
  let titles = readTitles();
  for (let i = 0; i < 20 && titles.length !== drafts.length; i++) {
    await sleep(1000);
    titles = readTitles();
  }
  if (titles.length !== drafts.length || titles[index] !== draft.title.trim()) {
    throw new Error(`편집기의 임시저장 목록이 API 와 다릅니다 (편집기 ${titles.length}개, API ${drafts.length}개)`);
  }
  ab(["eval", `document.querySelectorAll("a.link_info")[${index}].click()`]);
  await sleep(2000);
  const loaded = js<string>(`JSON.stringify(document.querySelector("textarea[placeholder*='제목'], input[placeholder*='제목']")?.value ?? "")`);
  if (loaded.trim() !== draft.title.trim()) throw new Error("임시저장 글이 편집기에 불러와지지 않았습니다");

  ab(["find", "role", "button", "click", "--name", "완료"]);
  await sleep(1500);
  const picked = js<boolean>(`(() => {
    const want = ${JSON.stringify(LABEL[visibility])};
    for (const r of document.querySelectorAll("input[type=radio]")) {
      const t = (r.closest("label")?.innerText ?? document.querySelector("label[for='" + r.id + "']")?.innerText ?? "").trim();
      if (t === want) { r.click(); return JSON.stringify(r.checked); }
    }
    return "false";
  })()`);
  if (!picked) throw new Error(`발행 창에서 "${LABEL[visibility]}"를 고르지 못했습니다`);

  // 대표 이미지: 발행 창의 "대표이미지 추가" 칸에 파일을 올린다. 실패해도 발행은 사람이 할 수 있으니 경고만 한다.
  if (thumbnail) {
    try {
      ab(["upload", ".box_thumb input[type=file]", thumbnail]);
      let set = false;
      for (let i = 0; i < 30 && !set; i++) {
        await sleep(1000);
        set = js<boolean>(
          `JSON.stringify([...document.querySelectorAll(".box_thumb, .box_thumb *")].some(e => /daumcdn\\.net\\/thumb|kakaocdn/.test(getComputedStyle(e).backgroundImage)))`,
        );
      }
      if (set) console.log(`대표 이미지를 넣었습니다: ${thumbnail}`);
      else console.error(`경고: 대표 이미지가 발행 창에 보이지 않습니다. 창에서 직접 넣어 주세요 (${thumbnail})`);
    } catch (e) {
      console.error(`경고: 대표 이미지를 넣지 못했습니다 (${e instanceof Error ? e.message : e}). 창에서 직접 넣어 주세요`);
    }
  }

  // 마지막 버튼의 글자는 공개 범위에 따라 바뀐다. 화면에서 읽는다(누르지 않는다).
  const button = js<string>(`JSON.stringify([...document.querySelectorAll("[role=dialog] button, .layer_post button")].map(b => b.innerText.trim()).filter(t => t && t !== "취소" && !/더보기|파일 선택|선택 안 함/.test(t)).pop() ?? "발행")`);
  if (check) {
    console.log(`확인만 했습니다: 임시저장을 불러왔고, 발행 창에서 "${LABEL[visibility]}"를 골랐고, 마지막 버튼은 "${button}"입니다. 아무것도 발행하지 않았습니다.`);
    return;
  }
  console.log(`\n브라우저 창에 발행 창을 띄웠습니다 (공개 범위: ${LABEL[visibility]}).`);
  console.log(`"${button}" 버튼을 누르고 캡차를 풀어 주세요. 발행되면 창은 저절로 닫힙니다. (최대 15분 기다림)\n`);

  const until = Date.now() + WAIT_MS;
  let failures = 0;
  while (Date.now() < until) {
    await sleep(5000);
    try {
      ab(["get", "url"]);
    } catch {
      throw new Error("브라우저 창이 닫혔습니다. 발행하지 않았다면 임시저장은 그대로 남아 있습니다");
    }
    // 글 목록 조회가 잠깐 실패해도(네트워크 끊김 등) 사람이 캡차를 푸는 중일 수 있으니 창을 닫지 않는다.
    let posts;
    try {
      posts = await client.listPosts({ keyword: draft.title });
      failures = 0;
    } catch (e) {
      if (++failures >= 12) throw new Error(`글 목록을 1분 넘게 조회하지 못했습니다 (${e instanceof Error ? e.message : e}). 임시저장은 그대로 남아 있습니다`);
      continue;
    }
    const found = posts.items.find((p) => !before.has(String(p.id)));
    if (found) {
      const entryUrl = found.permalink ?? `https://${await client.blog()}.tistory.com/${found.id}`;
      console.log(`발행됐습니다: ${entryUrl} (${found.visibility})`);
      console.log(`RESULT ${JSON.stringify({ id: String(found.id), entryUrl, visibility: found.visibility })}`);
      return;
    }
  }
  throw new Error("15분 안에 발행되지 않았습니다. 임시저장은 그대로 남아 있습니다");
}

main()
  .catch((e) => {
    console.error("반자동 발행 실패:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(closeOnce);
