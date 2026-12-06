import { Answer, Question } from "./types";
import { parseHtml } from "./html";

/**
 * 网页端（`form#submitForm` 整卷）提交表单的拼装规则。
 *
 * 规则来自对第三方客户端 `com.example.cxclient` 的逆向（见
 * `workspace/reverse/CHAOXING_API.md` §4，对应 `WorkApi.putAnswers` / `WorkApi$send$2`）：
 *
 *   1. 页面 `form#submitForm` 里所有 `input[name]` 原样回传（一次性状态，不能丢）
 *   2. `pyFlag`：交卷 `""`，暂存 `"1"`
 *   3. `answerwqbid`：每题 `id + ","` 依次拼接
 *   4. 每题：
 *        `answertype{id}` = 题型数字
 *        单选/多选/判断(0/1/3)  `answer{id}`          = 原始答案串（多选字母连写，判断 true/false）
 *        填空(2)                `answerEditor{id}{i}` = 第 i 空（i 从 1 起），值是 `<p>…</p>` 富文本
 *        简答/论述(4/6)          `answer{id}`          = 富文本（文本转富文本后**再接**附件 HTML）
 *
 * 注意：手机端逐题接口 `doNormalHomeWorkSubmit` 用的是另一套字段名
 * （`answer{id}{i}` + `blankNum{id}` + 纯文本），两者不能混用，见 `buildPhoneSubmitForm`。
 */

/** 网页端能安全提交的题型（对应客户端的 NATIVE_TYPES） */
export const WEB_SUPPORTED_TYPE_CODES = new Set(["0", "1", "2", "3", "4", "6"]);
/** 需要按富文本提交的题型（对应客户端的 TEXT_TYPES） */
export const WEB_TEXT_TYPE_CODES = new Set(["4", "6"]);
/** 填空题在客户端内部用 \u0001 分隔各空 */
export const BLANK_SEP = "\u0001";

export function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 纯文本 → 超星富文本：每行一个 `<p>`，空行 `<p><br></p>`，行间不加分隔符。
 * 与客户端 `WorkApi.textToHtml` 一致。
 */
export function textToHtml(text: string): string {
    const trimmed = (text ?? "").trim();
    if (!trimmed) return "";
    return trimmed
        .split(/\r?\n/)
        .map((line) => {
            const escaped = escapeHtml(line);
            return `<p>${escaped.trim() ? escaped : "<br>"}</p>`;
        })
        .join("");
}

/** 富文本 → 纯文本（读回页面上已存的作答用），与客户端 `WorkApi.htmlToText` 一致 */
export function htmlToText(html: string): string {
    if (!html || !html.trim()) return "";
    const doc = parseHtml(html.replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n"));
    return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

/** 页面里这些题型没法用网页端表单安全提交（连线/排序/完型/阅读理解等） */
export function unsupportedWebTypes(questions: Array<Pick<Question, "id" | "typeCode" | "typeName">>): string[] {
    const bad: string[] = [];
    for (const q of questions) {
        if (!WEB_SUPPORTED_TYPE_CODES.has(String(q.typeCode))) {
            bad.push(`${q.typeName ?? "题目"}#${q.id}（type=${q.typeCode}）`);
        }
    }
    return bad;
}

/**
 * 手机端逐题链路（`doNormalHomeWorkSubmit`）同样只放行 {0,1,2,3,4,6}。
 *
 * 逆向资料里没有任何证据表明手机端逐题接口能正确接收连线/排序/完型/阅读理解/
 * 名词解释/计算题/分录题/资料题/共用选项题（5/7/9/10/11/13/14/15/18/19/20 等），
 * 旧实现把它们当纯文本交上去，服务器那边多半收错。与其错交，不如拦下来让用户去官方端完成。
 */
export function unsupportedPhoneTypes(questions: Array<Pick<Question, "id" | "typeCode" | "typeName">>): string[] {
    return unsupportedWebTypes(questions);
}

export interface WebSubmitInput {
    /** 页面 form#submitForm 里所有 input[name] 的 name→value */
    fields: Record<string, string>;
    /** 页面上的题目顺序（answerwqbid 按它拼） */
    questions: Array<Pick<Question, "id" | "typeCode" | "blankCount">>;
    /** 用户的作答（按 questionId 匹配；缺省按未作答处理） */
    answers: Answer[];
    /** true = 只暂存不交卷 */
    draft: boolean;
    /** 题目 id → 已上传附件的嵌入 HTML（接在简答/论述的富文本后面） */
    attachments?: Record<string, string[]>;
}

/**
 * 拼装网页端提交表单。
 *
 * 与客户端一致：所有题目都会写答案字段，未作答的题写空值（客户端也是这样做的，
 * 页面里原有的作答会被笔记里的内容覆盖）。
 */
export function buildWebSubmitForm(input: WebSubmitInput): Record<string, string> {
    const form: Record<string, string> = { ...input.fields };
    form["pyFlag"] = input.draft ? "1" : "";
    form["answerwqbid"] = input.questions.map((q) => `${q.id},`).join("");

    const byId = new Map(input.answers.map((a) => [a.questionId, a]));

    for (const question of input.questions) {
        const id = question.id;
        const answer = byId.get(id);
        const typeCode = String(answer?.typeCode ?? question.typeCode ?? "");
        form[`answertype${id}`] = typeCode;

        if (typeCode === "2") {
            const blanks = answer?.blanks ?? [];
            const count = Math.max(question.blankCount ?? 0, blanks.length, 1);
            for (let i = 0; i < count; i++) {
                form[`answerEditor${id}${i + 1}`] = textToHtml(blanks[i] ?? "");
            }
            continue;
        }

        if (WEB_TEXT_TYPE_CODES.has(typeCode)) {
            // 客户端 putAnswers：type 4/6 = textToHtml(text) + 附件 HTML
            const attachmentHtml = (input.attachments?.[id] ?? []).join("");
            form[`answer${id}`] = textToHtml(answer?.value ?? "") + attachmentHtml;
            continue;
        }

        // 单选 / 多选 / 判断：原始答案串
        form[`answer${id}`] = answer?.value ?? "";
    }

    return form;
}

/** 提交地址：页面 form 的 action 追加客户端固定使用的查询串 */
export function buildWebSubmitUrl(action: string, draft: boolean): string {
    const suffix = draft
        ? "&pyFlag=1&ua=pc&formType=post&saveStatus=1&version=1"
        : "&ua=pc&formType=post&saveStatus=1&version=1";
    return action.includes("?") ? `${action}${suffix}` : `${action}?${suffix.slice(1)}`;
}

/** 章节测验暂存地址：客户端 `WorkApi$saveChapter$2` 固定追加的查询串（注意结尾是 tempsave=1） */
export function buildChapterSaveUrl(action: string): string {
    const suffix = "ua=pc&formType=post&saveStatus=1&version=1&tempsave=1";
    return action.includes("?") ? `${action}&${suffix}` : `${action}?${suffix}`;
}

/**
 * 章节测验正式交卷地址：页面 form 的 action 原文（`addStudentWorkNewWeb?…`，里面带
 * `_classId`/`courseid`/`token`/`totalQuestionNum`/`workid`/`cpi`/`jobid`/`knowledgeid` 等一次性参数），
 * 再补上 `ua=pc&formType=post&saveStatus=1&version=1`。
 *
 * 与公开实现一致（roitium/cxbrush `WorkForm.SubmitURL()`；oines/xxt-sign-android《章节测验》，
 * 后者用真实账号验证过「action 原文 + 这四个参数」可以交卷成功）。用 set 而不是拼接，
 * 避免页面 action 里已经带同名参数时重复。
 */
export function buildChapterSubmitUrl(action: string): string {
    try {
        const url = new URL(action);
        url.searchParams.set("ua", "pc");
        url.searchParams.set("formType", "post");
        url.searchParams.set("saveStatus", "1");
        url.searchParams.set("version", "1");
        return url.toString();
    } catch {
        const suffix = "ua=pc&formType=post&saveStatus=1&version=1";
        return action.includes("?") ? `${action}&${suffix}` : `${action}?${suffix}`;
    }
}
