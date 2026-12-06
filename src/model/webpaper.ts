import { MarkdownOptions, nodeToMarkdown, parseHtml } from "./html";
import { Question, QuestionKind, QuestionOption, QUESTION_KIND_BY_CODE, QUESTION_TYPE_NAME } from "./types";
import { htmlToText } from "./webform";

/**
 * 网页端作业页（`mooc2/work/list` 里点进去的那个页面）的解析。
 *
 * 选择器与字段含义来自对第三方客户端的逆向（`workspace/reverse/CHAOXING_API.md` §2/§3，
 * 对应 `WorkApi$paper$2` 与 `WorkApi.parseQuestion`）：
 *
 *   form#submitForm          → action（提交地址）+ 全部 input[name]（一次性隐藏字段）
 *   input#uploadEnc          → enc2（附件上传用）
 *   input#uploadTimeStamp    → t
 *   input#userId             → uid
 *   div.questionLi[data]     → 一道题
 *     input#answertype{id}   → 题型
 *     input[name=tiankongsize{id}] → 填空空数
 *     h3.mark_name           → 题号 + 题干（去掉 span.colorShallow）
 *     div.answerBg           → 选项（.num_option[data] 是选项键，.answer_p 是选项内容）
 *     input#answer{id} / textarea#answer{id} / textarea[name=answerEditor{id}{i}] → 已存作答
 *
 * 章节测验页：`ChapterQuizSubmit` 的 READY_JS 要求页面有 `form#form1`、`confirmSubmitWork`、
 * `submitCheckTimes`、`jQuery`，并用 `div.singleQuesId[data]` 枚举题号拼 `answerwqbid`；
 * 答案写进 `#answer{id}` / `answerEditor{id}{i}`（UE 编辑器或同名元素）。`WorkApi.chapterPaper`
 * 的函数体在 jadx 里没反编译成功，所以章节页的题目块与隐藏字段到底取哪个 form 没有直接证据，
 * 这里的兜底（form#form1、div.singleQuesId）是按上面这段脚本推出来的，需要线上核对；
 * 页面没给 `input#answertype{id}` 时题型为 -1，会在提交前被白名单拦下。
 */

export interface WebPaper {
    /** 试卷页地址（提交时的 Referer） */
    pageUrl: string;
    /** form#submitForm（或章节页的 form#form1）的 action（绝对地址）；只读页为 null */
    action: string | null;
    /** 表单内所有 input[name] 的 name→value */
    fields: Record<string, string>;
    questions: Question[];
    /** 附件上传参数 */
    upload: { enc2: string; t: string; uid: string };
    title?: string;
    /** 页面提示（div.word_null p） */
    tip?: string;
    /** 没有作答表单：已批阅/只读页 */
    viewOnly: boolean;
    /** 章节测验页（form#form1 + div.singleQuesId） */
    chapter: boolean;
}

function absUrl(raw: string | null | undefined, base: string): string {
    if (!raw) return "";
    try {
        return new URL(raw, base).toString();
    } catch {
        return raw;
    }
}

function textOf(el: Element | null): string {
    return (el?.textContent ?? "").trim();
}

/**
 * 选项键。
 *
 * 普通作业页 `.num_option[data]` 就是 "A"/"B"；章节测验页的 `data` 形如 `"A|true|false"`
 * （判断题第一段直接是 `true`/`false`），提交时服务器认的是第一段，所以这里统一取第一段。
 */
function optionKey(el: Element): string {
    const raw = (el.getAttribute("data") ?? "").trim();
    const first = raw.split("|")[0]?.trim() ?? "";
    return first || textOf(el);
}

async function parseWebQuestion(block: Element, opts: MarkdownOptions): Promise<Question | null> {
    const id = block.getAttribute("data") ?? "";
    if (!id) return null;

    const typeCode =
        block.querySelector(`input[id="answertype${id}"], input[name="answertype${id}"]`)?.getAttribute("value") ??
        "-1";
    const kind: QuestionKind = QUESTION_KIND_BY_CODE[typeCode] ?? "unknown";
    const typeName = block.getAttribute("typeName")?.trim() || QUESTION_TYPE_NAME[typeCode] || "题目";

    // 题干：h3.mark_name 去掉题型标签后转 markdown
    let title = "";
    const head = block.querySelector("h3.mark_name");
    if (head) {
        const clone = head.cloneNode(true) as Element;
        for (const junk of Array.from(clone.querySelectorAll("span.colorShallow"))) junk.remove();
        title = await nodeToMarkdown(clone, opts);
        // 题号形如「1.」/「1、」，去掉
        title = title.replace(/^\s*\d+\s*[.、,，)]\s*/, "").trim();
    }

    // 选项
    const options: QuestionOption[] = [];
    for (const bg of Array.from(block.querySelectorAll("div.answerBg"))) {
        const keyEl = bg.querySelector(".num_option, .num_option_dx");
        if (!keyEl) continue;
        const key = optionKey(keyEl);
        if (!key) continue;
        const body = bg.querySelector(".answer_p");
        const text = body ? await nodeToMarkdown(body, opts) : "";
        options.push({ letter: key, text: text || textOf(body) });
    }
    // 章节测验页没有 div.answerBg：选项是 span.num_option[data]（客户端脚本用 .choice{id}[data] 点选）
    if (options.length === 0) {
        for (const keyEl of Array.from(block.querySelectorAll("span.num_option[data], span.num_option_dx[data]"))) {
            const key = optionKey(keyEl);
            if (!key) continue;
            const row = keyEl.closest("li, div");
            const body = row?.querySelector(".answer_p") ?? null;
            const text = body ? await nodeToMarkdown(body, opts) : "";
            options.push({ letter: key, text: text || textOf(body) });
        }
    }

    // 填空空数
    const blankRaw = block.querySelector(`input[name="tiankongsize${id}"]`)?.getAttribute("value") ?? "";
    const blankCount = kind === "completion" ? Math.max(parseInt(blankRaw, 10) || 0, 1) : 0;

    // 页面上已有的作答
    let existingAnswer = "";
    if (kind === "completion") {
        const parts: string[] = [];
        for (let i = 1; i <= Math.max(blankCount, 1); i++) {
            const ta = block.querySelector(
                `textarea[name="answerEditor${id}${i}"], textarea[id="answerEditor${id}${i}"]`,
            );
            parts.push(ta ? htmlToText(ta.textContent ?? "") : "");
        }
        existingAnswer = parts.join("\n");
    } else if (kind === "subjective") {
        const ta = block.querySelector(`textarea#answer${id}, textarea[name="answer${id}"]`);
        existingAnswer = ta ? htmlToText(ta.textContent ?? "") : "";
    } else {
        const input = block.querySelector(`input#answer${id}, input[name="answer${id}"]`);
        existingAnswer = input?.getAttribute("value") ?? "";
        if (!existingAnswer) {
            existingAnswer = Array.from(block.querySelectorAll(".check_answer, .check_answer_dx"))
                .map((el) => el.getAttribute("data") ?? "")
                .join("");
        }
    }

    return {
        id,
        typeCode,
        kind,
        typeName,
        title,
        options,
        blankCount,
        existingAnswer: existingAnswer || undefined,
    };
}

/** 解析网页端作业页 */
export async function parseWebPaper(html: string, pageUrl: string, opts: MarkdownOptions = {}): Promise<WebPaper> {
    const doc = parseHtml(html);
    // 提交表单：普通作业是 form#submitForm；章节测验页是 form#form1，
    // 兜底再按 action 认（公开实现 roitium/cxbrush：id=form1 或 action 含 addStudentWorkNewWeb）
    const form =
        doc.querySelector("form#submitForm") ??
        doc.querySelector("form#form1") ??
        Array.from(doc.querySelectorAll("form")).find((f) =>
            (f.getAttribute("action") ?? "").includes("addStudentWorkNewWeb"),
        ) ??
        null;
    const action = form ? absUrl(form.getAttribute("action"), pageUrl) || null : null;

    const singleBlocks = Array.from(doc.querySelectorAll("div.singleQuesId"));
    const chapter =
        singleBlocks.length > 0 &&
        (Boolean(doc.querySelector("form#form1")) || (action ?? "").includes("addStudentWorkNewWeb"));

    // 表单里所有带 name 的控件，一个都不能少：服务器按 answerwqbid 里的题号逐个点数，
    // 少字段会回「无效的提交，参数异常！」。所以除 input 外还要收 textarea（填空/简答的答案域）和 select。
    const fields: Record<string, string> = {};
    if (form) {
        for (const el of Array.from(form.querySelectorAll("input[name], textarea[name], select[name]"))) {
            const name = el.getAttribute("name") ?? "";
            if (!name) continue;
            const type = (el.getAttribute("type") ?? "").toLowerCase();
            if (type === "submit" || type === "button" || type === "reset" || type === "file") continue;
            const tag = el.tagName.toLowerCase();
            if (tag === "textarea") {
                fields[name] = el.textContent ?? "";
            } else if (tag === "select") {
                const selected = el.querySelector("option[selected]") ?? el.querySelector("option");
                fields[name] = selected?.getAttribute("value") ?? "";
            } else {
                fields[name] = el.getAttribute("value") ?? "";
            }
        }
    }

    const questions: Question[] = [];
    const normalBlocks = Array.from(doc.querySelectorAll("div.questionLi"));
    const blocks = normalBlocks.length > 0 ? normalBlocks : singleBlocks;
    for (const block of blocks) {
        const q = await parseWebQuestion(block, opts);
        if (q) questions.push(q);
    }

    const tip = textOf(doc.querySelector("div.word_null p")) || undefined;
    const title = textOf(doc.querySelector("h2.mark_title")) || undefined;

    return {
        pageUrl,
        action,
        fields,
        questions,
        upload: {
            enc2: doc.querySelector("input#uploadEnc")?.getAttribute("value") ?? "",
            t: doc.querySelector("input#uploadTimeStamp")?.getAttribute("value") ?? "",
            uid: doc.querySelector("input#userId")?.getAttribute("value") ?? "",
        },
        title,
        tip,
        viewOnly: !form,
        chapter,
    };
}
