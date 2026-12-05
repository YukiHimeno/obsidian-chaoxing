/**
 * 附件上传相关的纯逻辑（逆向自 `com.example.cxclient` 的 `WorkApi$upload$2` 与 `WorkApi.attHtml`）。
 *
 * 上传接口（`WorkApi$upload$2`）：
 *   POST https://mooc1.chaoxing.com/upload-ans/ueditorupload/attachment
 *        ?uploadtype=work&source=1&enc2=<试卷页 input#uploadEnc>&t=<input#uploadTimeStamp>&uid=<input#userId>
 *   multipart/form-data，字段名 `upfile`（带文件名与 mime，缺省 application/octet-stream）
 *   头：Referer = 试卷页地址，Origin = https://mooc1.chaoxing.com
 *   响应 JSON：state == "SUCCESS" 才算成功，取 objectid、fileType（去掉前导点、转小写；
 *              fileType 为空时取文件名最后一个点之后的部分）
 *
 * 上传成功后用 `WorkApi.attHtml(oid, name, ext)` 生成嵌进答案富文本的 HTML：
 *   图片（jpg/png/gif/jpeg）→ `<p><img class="ans-ued-img" src="https://p.ananas.chaoxing.com/star3/origin/{oid}"></p>`
 *   其它 → `<p><br></p><div class="editor-iframe" …><iframe … module="insertAttach" objectid= filename= filetype= filesize="" name=Base64(encodeURIComponent({objectid,name,type,size:""})) …></iframe></div><p><br></p>`
 */

export const IMAGE_EXTS = new Set(["jpg", "png", "gif", "jpeg"]);

export interface AttachmentRef {
    /** 笔记里写的原始嵌入语法 */
    raw: string;
    /** 文件名或库内路径 */
    target: string;
}

/** Obsidian 嵌入 `![[文件]]` 与 Markdown 图片 `![alt](路径)` */
const EMBED_RE = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** 把答案文本里的本地附件引用摘出来（网络图片链接不算附件，原样保留） */
export function extractAttachmentRefs(text: string): { text: string; refs: AttachmentRef[] } {
    const refs: AttachmentRef[] = [];
    const cleaned = (text ?? "").replace(EMBED_RE, (raw: string, wiki?: string, md?: string) => {
        const target = String(wiki ?? md ?? "").trim();
        if (target && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) refs.push({ raw, target });
        return "";
    });
    return { text: cleaned.replace(/[ \t]+\n/g, "\n").trim(), refs };
}

export function extOf(name: string): string {
    const index = name.lastIndexOf(".");
    return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

const MIME_BY_EXT: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    pdf: "application/pdf",
    txt: "text/plain",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    zip: "application/zip",
    rar: "application/x-rar-compressed",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
};

/** 客户端没给 mime 时用 application/octet-stream；这里按扩展名尽量给准 */
export function guessMime(name: string): string {
    return MIME_BY_EXT[extOf(name)] ?? "application/octet-stream";
}

export function makeBoundary(): string {
    return `----cx${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

/** 单文件 multipart/form-data 请求体（字段名固定 upfile，与客户端一致） */
export function buildMultipartBody(
    field: string,
    name: string,
    mime: string,
    data: ArrayBuffer,
    boundary: string,
): ArrayBuffer {
    const safeName = name.replace(/["\r\n]/g, "_");
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    const encoder = new TextEncoder();
    const headBytes = encoder.encode(head);
    const tailBytes = encoder.encode(tail);
    const fileBytes = new Uint8Array(data);
    const out = new Uint8Array(headBytes.length + fileBytes.length + tailBytes.length);
    out.set(headBytes, 0);
    out.set(fileBytes, headBytes.length);
    out.set(tailBytes, headBytes.length + fileBytes.length);
    return out.buffer as ArrayBuffer;
}

function escapeAttr(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/**
 * 上传成功后嵌进答案的 HTML（与 `WorkApi.attHtml` 一致）。
 *
 * 非图片附件的 `name` 属性是 Base64(encodeURIComponent(json))。客户端用的是 Java 版
 * `encodeUriComponent`（把 `+` 还原成 `%20`），反编译输出里其余几处替换被截断，
 * 这里用 JS 的 `encodeURIComponent`，对 `{"objectid":…,"name":…,"type":…,"size":""}`
 * 这种内容两者的结果一致。
 */
export function attachmentHtml(oid: string, name: string, ext: string): string {
    const lower = ext.replace(/^\.+/, "").toLowerCase();
    if (IMAGE_EXTS.has(lower)) {
        const src = `https://p.ananas.chaoxing.com/star3/origin/${oid}`;
        return `<p><img class="ans-ued-img" src="${src}"></p>`;
    }
    const json = `{"objectid":${JSON.stringify(oid)},"name":${JSON.stringify(name)},"type":${JSON.stringify(
        lower,
    )},"size":""}`;
    const encoded = encodeURIComponent(json);
    const base64 = typeof btoa === "function" ? btoa(encoded) : "";
    return (
        `<p><br></p><div class="editor-iframe" contenteditable="false">` +
        `<iframe frameborder="0" scrolling="no" src="/ananas/common-modules/attachment/insertCloud.html" ` +
        `class="attach-iframe" module="insertAttach" objectid="${escapeAttr(oid)}" filename="${escapeAttr(
            name,
        )}" filetype="${escapeAttr(lower)}" filesize="" name="${base64}" ` +
        `style="display: block; max-width: 620px; width: 100%; height: 74px;"></iframe></div><p><br></p>`
    );
}
