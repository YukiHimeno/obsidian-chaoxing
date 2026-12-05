import { Answer, Paper, Question } from "./types";
import { buildWebSubmitForm } from "./webform";

/**
 * 交卷表单的拼装。
 *
 * 这里有两条互不兼容的链路，字段名完全不同，千万别混用：
 *
 * 1. 网页端整卷（`addStudentWorkNew` / 页面 form 的 action）—— `buildSubmitForm`
 *    规则逆向自第三方客户端，见 `webform.ts` 的注释与 `workspace/reverse/CHAOXING_API.md` §4：
 *      answertype{id}、answer{id}（选择/判断原文）、answerEditor{id}{i}（填空，<p>…</p> 富文本）、
 *      answer{id}（简答/论述，富文本）、answerwqbid、pyFlag
 *
 * 2. 手机端逐题（`doNormalHomeWorkSubmit`）—— `buildPhoneSubmitForm`
 *      type{id}、score{id}、answer{id} / answers{id}（多选复数）、answer{id}{i} + blankNum{id}（填空纯文本）
 */

/**
 * 网页端一次交卷的表单。
 *
 * 页面上的隐藏字段（totalQuestionNum、enc_work、workAnswerId 等都是服务器随页面下发的
 * 一次性状态）必须原样带回；答案字段按题型拼（富文本规则见 webform.ts）。
 * pyFlag 留空表示交卷，"1" 表示只保存不提交。
 */
export function buildSubmitForm(paper: Paper, answers: Answer[], draft: boolean): Record<string, string> {
    return buildWebSubmitForm({
        fields: paper.hiddenFields,
        questions: paper.questions.map((q) => ({
            id: q.id,
            typeCode: q.typeCode,
            blankCount: q.blankCount,
        })),
        answers,
        draft,
    });
}

/**
 * 手机端逐题提交的表单（doNormalHomeWorkSubmit）。
 *
 * 这种页面（`#phoneSubmit=1`）本身就是按题提交的：每道题带自己那份页面隐藏字段
 * （workRelationAnswerId、enc、encWork、questionId、index…），答案字段按题型拼：
 *   单选/判断 answer{id}，多选 answers{id}（复数），填空 answer{id}1..n + blankNum{id}，
 *   简答/其它 answer{id}。tempSave=true 表示只暂存。
 */
export function buildPhoneSubmitForm(
    question: Question | undefined,
    answer: Answer,
    draft: boolean,
): Record<string, string> {
    const form: Record<string, string> = { ...(question?.submitFields ?? {}) };
    form["tempSave"] = draft ? "true" : "false";
    const id = answer.questionId;
    form[`type${id}`] = answer.typeCode;
    if (question?.score) form[`score${id}`] = question.score;
    if (answer.kind === "multiple") {
        form[`answers${id}`] = answer.value;
    } else if (answer.kind === "completion") {
        const blanks = answer.blanks ?? [];
        blanks.forEach((blank, index) => {
            form[`answer${id}${index + 1}`] = blank;
        });
        form[`blankNum${id}`] = blanks.map((_, index) => `${index + 1},`).join("");
        form[`answer${id}`] = blanks.join("\n");
    } else {
        form[`answer${id}`] = answer.value;
    }
    return form;
}
