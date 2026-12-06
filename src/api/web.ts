import { MarkdownOptions, parseHtml } from "../model/html";
import { Answer, SubmitResult } from "../model/types";
import { buildChapterSaveUrl, buildChapterSubmitUrl, buildWebSubmitForm, buildWebSubmitUrl, unsupportedWebTypes } from "../model/webform";
import { attachmentHtml, buildMultipartBody, extOf, guessMime, makeBoundary } from "../model/attachments";
import { parseWebPaper, WebPaper } from "../model/webpaper";
import { ChaoxingAuthError, ChaoxingHttp, ChaoxingHttpError, looksLikeAuthFailure } from "./http";

/**
 * 网页端作业链路（第三方客户端 `com.example.cxclient` 用的那套）。
 *
 * 相比手机端逐题接口，它的优势是：提交地址、隐藏字段、题目 id 全部由页面给出，
 * 一次请求交整卷，填空/简答按富文本提交（`answerEditor{id}{n}` + `<p>…</p>`）。
 *
 *   作业入口参数  GET  mooc1.chaoxing.com/visit/stucoursemiddle → input#workEnc
 *   作业列表      GET  mooc1.chaoxing.com/mooc2/work/list?...&enc=<workEnc>
 *   试卷页        GET  列表 li[data] 给出的地址
 *   提交前校验    GET  mooc1.chaoxing.com/mooc-ans/work/validate?courseId=&classId=&cpi=
 *   提交/暂存     POST 试卷页 form#submitForm 的 action + &ua=pc&formType=post&saveStatus=1&version=1
 *
 * 详见 `workspace/reverse/CHAOXING_API.md`。
 */

const HOST_MOOC1 = "https://mooc1.chaoxing.com";
const REFERER_COURSE = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu";

/** 提交接口返回的 JSON（不同接口字段名不完全一致，都读一遍） */
interface SubmitJson {
    status?: unknown;
    msg?: unknown;
    message?: unknown;
    errorMsg?: unknown;
}

export interface WebCourseRef {
    courseId: string;
    clazzId: string;
    cpi: string;
}

export interface WebWorkEntry {
    title: string;
    status: string;
    time: string;
    /** 进入作业页的地址 */
    url: string;
}

export class ChaoxingWebApi {
    constructor(private http: ChaoxingHttp) {}

    /** workEnc 按 courseId|clazzId|cpi 缓存（客户端也是这么做的） */
    private workEncCache = new Map<string, string>();

    private cacheKey(course: WebCourseRef): string {
        return `${course.courseId}|${course.clazzId}|${course.cpi}`;
    }

    /** 作业入口参数：课程中间页里的 input#workEnc */
    async getWorkEnc(course: WebCourseRef): Promise<string> {
        const key = this.cacheKey(course);
        const cached = this.workEncCache.get(key);
        if (cached) return cached;

        const q = new URLSearchParams({
            courseid: course.courseId,
            clazzid: course.clazzId,
            cpi: course.cpi,
            ismooc2: "1",
            v: "2",
        });
        const text = await this.http.text({
            url: `${HOST_MOOC1}/visit/stucoursemiddle?${q.toString()}`,
            referer: REFERER_COURSE,
        });
        const doc = parseHtml(text);
        const value =
            doc.querySelector("input#workEnc")?.getAttribute("value") ??
            doc.querySelector("input[name=workEnc]")?.getAttribute("value") ??
            "";
        if (!value.trim()) {
            throw new ChaoxingHttpError("没取到作业入口参数 workEnc（课程页可能需要重新进入）", 200, text.slice(0, 300));
        }
        this.workEncCache.set(key, value);
        return value;
    }

    /** 作业列表（mooc2/work/list） */
    async listWorks(course: WebCourseRef): Promise<{ items: WebWorkEntry[]; listUrl: string }> {
        const enc = await this.getWorkEnc(course);
        const q = new URLSearchParams({
            courseId: course.courseId,
            classId: course.clazzId,
            cpi: course.cpi,
            ut: "s",
            enc,
        });
        const listUrl = `${HOST_MOOC1}/mooc2/work/list?${q.toString()}`;
        const text = await this.http.text({ url: listUrl, referer: REFERER_COURSE });
        const doc = parseHtml(text);

        const items: WebWorkEntry[] = [];
        for (const li of Array.from(doc.querySelectorAll("li[data]"))) {
            const raw = li.getAttribute("data") ?? "";
            if (!raw) continue;
            let url: string;
            try {
                url = new URL(raw, listUrl).toString();
            } catch {
                continue;
            }
            if (!url.includes("work")) continue;
            items.push({
                title: (li.querySelector("p.overHidden2")?.textContent ?? "").trim() || "作业",
                status: (li.querySelector("p.status")?.textContent ?? "").trim(),
                time: (li.querySelector("div.time")?.textContent ?? "").trim(),
                url,
            });
        }
        return { items, listUrl };
    }

    /** 拉取并解析试卷页 */
    async fetchPaper(url: string, referer?: string, opts: MarkdownOptions = {}): Promise<WebPaper> {
        const text = await this.http.text({ url, referer });
        if (text.includes("antispider")) {
            throw new ChaoxingHttpError("触发了超星反爬验证，请稍后再试", 200, text.slice(0, 300));
        }
        return parseWebPaper(text, url, opts);
    }

    /** 按作业 id 在列表里找到入口并取卷；找不到返回 null */
    async findPaperForWork(course: WebCourseRef, workId: string, opts: MarkdownOptions = {}): Promise<WebPaper | null> {
        const { items, listUrl } = await this.listWorks(course);
        const target = items.find(
            (item) => item.url.includes(`workId=${workId}`) || item.url.includes(`taskrefId=${workId}`),
        );
        if (!target) return null;
        return this.fetchPaper(target.url, listUrl, opts);
    }

    /**
     * 章节测验入口：知识卡片页（脚本里的 `mArg`）→ `/mooc-ans/api/work`（服务器再 302 到真正的答题页）。
     *
     * 章节测验不在 `mooc2/work/list` 里，只能走这条链。依据公开实现（roitium/cxbrush `course.go`/`work.go`，
     * oines/xxt-sign-android《章节测验》）：
     *   - 卡片页 GET /mooc-ans/knowledge/cards?clazzid=&courseid=&knowledgeid=&num=0&ut=s&cpi=&mooc2=0
     *            &isMicroCourse=false&editorPreview=0
     *     页面里 `mArg = { defaults:{cpi,ktoken,knowledgeid,clazzId,courseid,…}, mooc2,
     *            attachments:[{type:"workid", enc, jobid, property:{workid,_jobid,schoolid,worktype,title}}] }`
     *   - 答题页 GET /mooc-ans/api/work?api=1&workId=[schoolid-]workid&jobid=&originJobId=&needRedirect=true
     *            &skipHeader=true&knowledgeid=&ktoken=&cpi=&ut=s&clazzId=&type=(workB 时为 b)&enc=
     *            &mooc2=1&courseid=
     *     必须带 `api=1`，否则拿到的只是外壳页。
     */
    async listChapterWorks(course: WebCourseRef, knowledgeId: string): Promise<WebWorkEntry[]> {
        const q = new URLSearchParams({
            clazzid: course.clazzId,
            courseid: course.courseId,
            knowledgeid: knowledgeId,
            num: "0",
            ut: "s",
            cpi: course.cpi,
            mooc2: "0",
            isMicroCourse: "false",
            editorPreview: "0",
        });
        const cardsUrl = `${HOST_MOOC1}/mooc-ans/knowledge/cards?${q.toString()}`;
        const text = await this.http.text({ url: cardsUrl, referer: REFERER_COURSE });
        const mArg = extractMArg(text);
        if (!mArg) return [];

        const defaults = (mArg.defaults ?? {}) as Record<string, unknown>;
        const ktoken = str(defaults.ktoken);
        const cpi = str(defaults.cpi) || course.cpi;
        const mooc2 = Number(mArg.mooc2) === 1;
        const attachments = Array.isArray(mArg.attachments) ? (mArg.attachments as unknown[]) : [];

        const out: WebWorkEntry[] = [];
        for (const raw of attachments) {
            const item = raw as Record<string, unknown> | null;
            if (!item) continue;
            const prop = (item.property ?? {}) as Record<string, unknown>;
            if (str(item.type) !== "workid" && str(item.module) !== "work") continue;
            const workid = str(prop.workid);
            if (!workid) continue;

            const jobid = str(item.jobid) || str(prop._jobid);
            const originJobId = str(prop._jobid) || jobid;
            const schoolid = str(prop.schoolid);
            const worktype = str(prop.worktype);
            const params = new URLSearchParams({
                api: "1",
                workId: schoolid ? `${schoolid}-${workid}` : workid,
                jobid,
                originJobId,
                needRedirect: "true",
                skipHeader: "true",
                knowledgeid: knowledgeId,
                ktoken,
                cpi,
                ut: "s",
                clazzId: course.clazzId,
                type: worktype === "workB" ? "b" : "",
                enc: str(item.enc),
                courseid: course.courseId,
            });
            if (mooc2) params.set("mooc2", "1");
            out.push({
                title: str(prop.title) || str(prop.name) || "章节测验",
                status: "",
                time: "",
                url: `${HOST_MOOC1}/mooc-ans/api/work?${params.toString()}`,
            });
        }
        return out;
    }

    /**
     * 提交前校验（客户端在正式交卷前都会做）。
     * 返回值：1 = 账号状态异常；2 = 需要图片验证码；其它 = 可以提交。
     */
    async validate(paper: WebPaper): Promise<number> {
        const f = paper.fields;
        const q = new URLSearchParams({
            courseId: f["courseId"] ?? "",
            classId: f["classId"] ?? "",
            cpi: f["cpi"] ?? "",
        });
        const res = await this.http.request({
            url: `${HOST_MOOC1}/mooc-ans/work/validate?${q.toString()}`,
            referer: paper.pageUrl,
            extraHeaders: { "X-Requested-With": "XMLHttpRequest" },
        });
        try {
            const parsed = res.json as { status?: unknown } | null;
            const status = Number(parsed?.status);
            return Number.isFinite(status) ? status : -1;
        } catch {
            return -1;
        }
    }

    /** 提交（或暂存）整卷 */
    async submit(
        paper: WebPaper,
        answers: Answer[],
        opts: {
            draft?: boolean;
            skipValidate?: boolean;
            attachments?: Record<string, string[]>;
            /** true = 不拦截网页端不支持的题型，按纯文本原样提交（用户显式选择） */
            allowUnsupported?: boolean;
        } = {},
    ): Promise<SubmitResult> {
        const draft = Boolean(opts.draft);

        if (!paper.action) {
            return {
                ok: false,
                msg: paper.viewOnly
                    ? "这份作业页面没有作答表单（可能已批阅或已过时效），无法提交"
                    : "页面里没找到提交地址（form#submitForm 的 action）",
            };
        }
        if (paper.questions.length === 0) {
            return { ok: false, msg: "页面里没有解析出题目，无法提交" };
        }

        const unsupported = opts.allowUnsupported ? [] : unsupportedWebTypes(paper.questions);
        if (unsupported.length > 0) {
            return {
                ok: false,
                msg: `有 ${unsupported.length} 道题的题型网页端表单不支持：${unsupported.slice(0, 5).join("、")}${
                    unsupported.length > 5 ? "…" : ""
                }；请到官方网页/手机端完成这几题`,
            };
        }

        // 章节测验：暂存与正式交卷都在插件里直接发请求（见 submitChapter 的依据说明）
        if (paper.chapter) {
            return this.submitChapter(paper, answers, draft, opts.attachments, opts.allowUnsupported);
        }

        if (!draft && !opts.skipValidate) {
            const status = await this.validate(paper);
            if (status === 1) throw new ChaoxingAuthError("账号状态异常，请重新登录后再提交");
            if (status === 2) {
                return {
                    ok: false,
                    msg: "这次提交需要图片验证码，插件无法自动通过；请先「保存（暂存）」，再到官方网页端提交",
                };
            }
        }

        const form = buildWebSubmitForm({
            fields: paper.fields,
            questions: paper.questions,
            answers,
            draft,
            attachments: opts.attachments,
        });

        const endpoint = buildWebSubmitUrl(paper.action, draft);
        const res = await this.http.request({
            url: endpoint,
            method: "POST",
            body: new URLSearchParams(form).toString(),
            contentType: "application/x-www-form-urlencoded; charset=UTF-8",
            referer: paper.pageUrl,
            extraHeaders: {
                "X-Requested-With": "XMLHttpRequest",
                Origin: HOST_MOOC1,
                Accept: "application/json, text/javascript, */*; q=0.01",
            },
        });

        const text = res.text ?? "";
        if (looksLikeAuthFailure(text) || text.includes("passport2.chaoxing.com/login")) {
            throw new ChaoxingAuthError();
        }

        let parsed: SubmitJson | null = null;
        try {
            parsed = res.json as SubmitJson;
        } catch {
            parsed = null;
        }

        if (!parsed) {
            const ok = /"status"\s*:\s*true/i.test(text);
            return {
                ok,
                msg: ok
                    ? draft
                        ? "已暂时保存，完成后记得提交"
                        : "作业已提交"
                    : `提交接口返回了非 JSON 内容（HTTP ${res.status}）：${text.replace(/\s+/g, " ").slice(0, 120)}`,
            };
        }

        const ok = parsed.status === true || parsed.status === "true";
        const serverMsg = String(parsed.message ?? parsed.msg ?? parsed.errorMsg ?? "").trim();
        return {
            ok,
            msg: ok
                ? draft
                    ? "已暂时保存，完成后记得提交"
                    : "作业已提交"
                : serverMsg || (draft ? "保存失败" : "提交失败"),
            debug: ok
                ? undefined
                : {
                      endpoint,
                      httpStatus: res.status,
                      serverMessage: serverMsg,
                      questionCount: paper.questions.length,
                      answerCount: answers.length,
                  },
        };
    }

    /**
     * 上传一个附件（图片/文件），返回可以嵌进答案富文本的 HTML。
     *
     * 依据 `WorkApi$upload$2`：POST upload-ans/ueditorupload/attachment，multipart 字段 `upfile`，
     * enc2 / t / uid 取自试卷页的 input#uploadEnc / #uploadTimeStamp / #userId，响应 state 必须是 SUCCESS。
     * 客户端给上传单独放宽了超时（写 10 分钟 / 读 2 分钟），这里取 2 分钟。
     */
    async uploadAttachment(
        paper: WebPaper,
        file: { name: string; data: ArrayBuffer; mime?: string },
    ): Promise<{ oid: string; name: string; ext: string; html: string }> {
        const { enc2, t, uid } = paper.upload;
        if (!enc2 || !enc2.trim()) {
            throw new ChaoxingHttpError("这份作业没有提供上传参数，请在网页里上传附件", 200, "");
        }
        const q = new URLSearchParams({ uploadtype: "work", source: "1", enc2, t: t ?? "", uid: uid ?? "" });
        const boundary = makeBoundary();
        const mime = file.mime ?? guessMime(file.name);
        const res = await this.http.request({
            url: `${HOST_MOOC1}/upload-ans/ueditorupload/attachment?${q.toString()}`,
            method: "POST",
            body: buildMultipartBody("upfile", file.name, mime, file.data, boundary),
            contentType: `multipart/form-data; boundary=${boundary}`,
            referer: paper.pageUrl,
            timeoutMs: 120_000,
            extraHeaders: {
                Origin: HOST_MOOC1,
                Accept: "application/json, text/javascript, */*; q=0.01",
            },
        });

        const text = res.text ?? "";
        if (looksLikeAuthFailure(text)) throw new ChaoxingAuthError();
        let parsed: { state?: unknown; objectid?: unknown; fileType?: unknown } | null = null;
        try {
            parsed = res.json as { state?: unknown; objectid?: unknown; fileType?: unknown };
        } catch {
            parsed = null;
        }
        if (!parsed) throw new ChaoxingHttpError("上传结果解析失败", res.status, text.slice(0, 300));
        const state = String(parsed.state ?? "").trim();
        if (state !== "SUCCESS") {
            throw new ChaoxingHttpError(`上传失败：${state || "未知错误"}`, res.status, text.slice(0, 300));
        }
        const oid = String(parsed.objectid ?? "").trim();
        if (!oid) throw new ChaoxingHttpError("上传失败：没有返回文件编号", res.status, text.slice(0, 300));
        let ext = String(parsed.fileType ?? "").replace(/^\.+/, "").trim();
        if (!ext) ext = extOf(file.name);
        ext = ext.toLowerCase();
        return { oid, name: file.name, ext, html: attachmentHtml(oid, file.name, ext) };
    }

    /**
     * 章节测验的提交前校验（客户端 `WorkApi.validateChapter`）。
     * GET /mooc-ans/work/validate?classId=&courseId=&knowledgeId=&cpi=&_=<时间戳>
     * 返回值：1 = 账号状态异常；2 = 需要图片验证码；其它 = 可以提交。
     */
    async validateChapter(paper: WebPaper): Promise<number> {
        const f = paper.fields;
        const q = new URLSearchParams({
            classId: f["classId"] ?? "",
            courseId: f["courseId"] ?? "",
            knowledgeId: f["knowledgeId"] ?? f["knowledgeid"] ?? "",
            cpi: f["cpi"] ?? "",
            _: String(Date.now()),
        });
        const res = await this.http.request({
            url: `${HOST_MOOC1}/mooc-ans/work/validate?${q.toString()}`,
            referer: paper.pageUrl,
            extraHeaders: { "X-Requested-With": "XMLHttpRequest" },
        });
        try {
            const status = Number((res.json as { status?: unknown } | null)?.status);
            return Number.isFinite(status) ? status : -1;
        } catch {
            return -1;
        }
    }

    /**
     * 章节测验暂存（客户端 `WorkApi$saveChapter$2`）：pyFlag=1，地址结尾带 tempsave=1
     */
    async saveChapter(
        paper: WebPaper,
        answers: Answer[],
        attachments?: Record<string, string[]>,
    ): Promise<SubmitResult> {
        return this.submitChapter(paper, answers, true, attachments);
    }

    /**
     * 章节测验：暂存或正式交卷，都在插件里发请求完成，不需要先去官方页面。
     *
     * 依据（公开实现，且用真实账号验证过）：
     *   - 端点 = 页面 form 的 action 原文（`addStudentWorkNewWeb?…`，带 `_classId`/`courseid`/`token`/
     *     `totalQuestionNum`/`workid`/`cpi`/`jobid`/`knowledgeid` 等一次性参数）
     *     + `ua=pc&formType=post&saveStatus=1&version=1`
     *   - body = 表单里所有带 name 的控件一个不少（`parseWebPaper` 已把 input/textarea/select 全收进
     *     `fields`），答案字段由 `buildWebSubmitForm` 覆盖；未作答的题也要写空 `answer{id}` 与
     *     `answertype{id}`——少字段服务器回「无效的提交，参数异常！」，缺填空的 `answertype` 回
     *     「无效的参数：code-2！」
     *   - `pyFlag`：暂存 `1`（地址再带 `tempsave=1`，与客户端 saveChapter 一致）；正式交卷为空
     *   - 成功响应：`{"msg":"success!","stuStatus":4,"status":true}`
     *
     * 第三方客户端是在 WebView 里让页面脚本 `submitCheckTimes()` 发这条请求；插件没有 WebView，
     * 但这条请求本身就是「表单序列化 + 固定查询参数」，可以直接发。
     */
    private async submitChapter(
        paper: WebPaper,
        answers: Answer[],
        draft: boolean,
        attachments?: Record<string, string[]>,
        /** true = 不拦截不支持的题型，按纯文本原样提交（用户显式选择） */
        allowUnsupported = false,
    ): Promise<SubmitResult> {
        if (!paper.action) {
            return { ok: false, msg: "这份测验的页面没有给出提交地址（form 的 action），无法在插件内提交" };
        }
        const unsupported = allowUnsupported ? [] : unsupportedWebTypes(paper.questions);
        if (unsupported.length > 0) {
            return {
                ok: false,
                msg: `这份测验里有插件暂不支持的题型：${unsupported.slice(0, 5).join("、")}${
                    unsupported.length > 5 ? "…" : ""
                }`,
            };
        }

        const status = await this.validateChapter(paper);
        if (status === 1) throw new ChaoxingAuthError("账号状态异常，请重新登录后再提交");
        if (status === 2 && !draft) {
            return {
                ok: false,
                msg: "这次提交需要图片验证码，插件无法自动通过；请先「保存（暂存）」，再到官方网页端提交",
            };
        }

        const form = buildWebSubmitForm({
            fields: paper.fields,
            questions: paper.questions,
            answers,
            draft,
            attachments,
        });
        const endpoint = draft ? buildChapterSaveUrl(paper.action) : buildChapterSubmitUrl(paper.action);
        const res = await this.http.request({
            url: endpoint,
            method: "POST",
            body: new URLSearchParams(form).toString(),
            contentType: "application/x-www-form-urlencoded; charset=UTF-8",
            referer: paper.pageUrl,
            extraHeaders: {
                "X-Requested-With": "XMLHttpRequest",
                Origin: HOST_MOOC1,
                Accept: "application/json, text/javascript, */*; q=0.01",
            },
        });

        const text = res.text ?? "";
        if (looksLikeAuthFailure(text) || text.includes("passport2.chaoxing.com/login")) {
            throw new ChaoxingAuthError();
        }
        let parsed: SubmitJson | null = null;
        try {
            parsed = res.json as SubmitJson;
        } catch {
            parsed = null;
        }
        const okMsg = draft ? "章节测验已暂时保存，之后可以直接在插件里交卷" : "章节测验已提交";
        if (!parsed) {
            const ok = /"status"\s*:\s*true/i.test(text);
            return {
                ok,
                msg: ok
                    ? okMsg
                    : `提交接口返回了非 JSON 内容（HTTP ${res.status}）：${text.replace(/\s+/g, " ").slice(0, 120)}`,
            };
        }
        const ok = parsed.status === true || parsed.status === "true";
        const serverMsg = String(parsed.message ?? parsed.msg ?? parsed.errorMsg ?? "").trim();
        return {
            ok,
            msg: ok ? okMsg : serverMsg || (draft ? "保存失败" : "提交失败"),
            debug: ok
                ? undefined
                : {
                      endpoint,
                      httpStatus: res.status,
                      serverMessage: serverMsg,
                      questionCount: paper.questions.length,
                      answerCount: answers.length,
                      fieldCount: Object.keys(form).length,
                  },
        };
    }
}

function str(value: unknown): string {
    if (value === null || value === undefined) return "";
    return String(value).trim();
}

/** 从卡片页 HTML 里取出 `mArg = {...}` 这段 JSON（按括号配平扫描，字符串里的括号不算） */
function extractMArg(html: string): Record<string, unknown> | null {
    const match = /mArg\s*=\s*\{/.exec(html);
    if (!match) return null;
    const start = match.index + match[0].length - 1;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < html.length; i++) {
        const ch = html[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === "\\") esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(start, i + 1)) as Record<string, unknown>;
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}
