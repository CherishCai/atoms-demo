//! 多问题提问卡片（`AskUserQuestion`）载荷构建、应答校验与模型文本格式化。
//!
//! 卡片载荷（`message.question`）结构：
//! `{ questions: [{ id, prompt, header, multi_select, options: [{ id, label, description }] }],
//!    allow_custom: true, status, auto_continue_at }`；
//! 应答条目 `AnswerItem` 的规范字段为 `question_id` / `selected_option_ids` / `custom_text`。

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// 单题答案：题目标识、所选选项 id 列表与可选的自定义文本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerItem {
    #[serde(alias = "questionId")]
    pub question_id: String,
    #[serde(
        default,
        alias = "option_ids",
        alias = "optionIds",
        alias = "selectedOptionIds"
    )]
    pub selected_option_ids: Vec<String>,
    #[serde(default, alias = "customText")]
    pub custom_text: Option<String>,
}

/// 解析后的单个选项。
#[derive(Debug, Clone)]
pub struct AskOption {
    pub label: String,
    pub description: String,
}

/// 解析后的单个问题。
#[derive(Debug, Clone)]
pub struct AskQuestion {
    pub prompt: String,
    pub header: String,
    pub multi_select: bool,
    pub options: Vec<AskOption>,
}

/// 校验并解析 `AskUserQuestion` 工具入参：1-4 个问题、每问 2-4 个非空选项。
pub fn parse_questions(args: &Value) -> Result<Vec<AskQuestion>, String> {
    let arr = args
        .get("questions")
        .and_then(Value::as_array)
        .ok_or("缺少 questions 数组")?;
    if arr.is_empty() || arr.len() > 4 {
        return Err("questions 数量必须为 1-4 个".into());
    }
    let mut out = Vec::new();
    for (i, q) in arr.iter().enumerate() {
        let prompt = q
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("第 {} 个问题缺少 question 文本", i + 1))?;
        let header = q
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(12).collect::<String>())
            .unwrap_or_else(|| "问题".to_string());
        let multi_select = q
            .get("multiSelect")
            .or_else(|| q.get("multi_select"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let opts = q
            .get("options")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("第 {} 个问题缺少 options", i + 1))?;
        if opts.len() < 2 || opts.len() > 4 {
            return Err(format!("第 {} 个问题选项数量必须为 2-4 个", i + 1));
        }
        let mut options = Vec::new();
        for (j, opt) in opts.iter().enumerate() {
            let label = opt
                .get("label")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("第 {} 个问题第 {} 个选项缺少 label", i + 1, j + 1))?;
            options.push(AskOption {
                label: label.to_string(),
                description: opt
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            });
        }
        out.push(AskQuestion {
            prompt: prompt.to_string(),
            header,
            multi_select,
            options,
        });
    }
    Ok(out)
}

/// 构造落库 / 广播用的多问题卡片载荷：题目 id 为 `q1..`，选项 id 为每题内 `opt_1..`。
pub fn build_question_payload(questions: &[AskQuestion], auto_continue_at: &str) -> Value {
    let questions: Vec<Value> = questions
        .iter()
        .enumerate()
        .map(|(qi, q)| {
            let options: Vec<Value> = q
                .options
                .iter()
                .enumerate()
                .map(|(oi, o)| {
                    json!({
                        "id": format!("opt_{}", oi + 1),
                        "label": o.label,
                        "description": o.description
                    })
                })
                .collect();
            json!({
                "id": format!("q{}", qi + 1),
                "prompt": q.prompt,
                "header": q.header,
                "multi_select": q.multi_select,
                "options": options
            })
        })
        .collect();
    json!({
        "questions": questions,
        "allow_custom": true,
        "status": "waiting",
        "auto_continue_at": auto_continue_at
    })
}

/// 按已落库的卡片载荷校验逐题答案：每题必答、选项 id 必须存在、单选最多一个、
/// 未选选项时必须填写自定义文本；未知 `question_id` 同样视为非法。
pub fn validate_answers(question: &Value, answers: &[AnswerItem]) -> Result<(), String> {
    let questions = question
        .get("questions")
        .and_then(Value::as_array)
        .ok_or("问题卡片缺少 questions 多问题结构")?;
    if questions.is_empty() {
        return Err("问题卡片不包含题目".into());
    }
    // 先拒绝引用了不存在题目的答案条目。
    for ans in answers {
        let known = questions
            .iter()
            .any(|q| q.get("id").and_then(Value::as_str) == Some(ans.question_id.as_str()));
        if !known {
            return Err(format!("未知的 question_id：{}", ans.question_id));
        }
    }
    for (qi, q) in questions.iter().enumerate() {
        let qid = q.get("id").and_then(Value::as_str).unwrap_or("");
        let multi = q
            .get("multi_select")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let answer = answers
            .iter()
            .find(|a| a.question_id == qid)
            .ok_or_else(|| format!("第 {} 题（{qid}）缺少回答", qi + 1))?;
        let option_ids: Vec<&str> = q
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .filter_map(|o| o.get("id").and_then(Value::as_str))
                    .collect()
            })
            .unwrap_or_default();
        for oid in &answer.selected_option_ids {
            if !option_ids.contains(&oid.as_str()) {
                return Err(format!("第 {} 题（{qid}）包含未知选项：{oid}", qi + 1));
            }
        }
        if !multi && answer.selected_option_ids.len() > 1 {
            return Err(format!("第 {} 题（{qid}）为单选，只能选择一个选项", qi + 1));
        }
        let has_custom = answer
            .custom_text
            .as_deref()
            .map(str::trim)
            .map(|t| !t.is_empty())
            .unwrap_or(false);
        if answer.selected_option_ids.is_empty() && !has_custom {
            return Err(format!(
                "第 {} 题（{qid}）必须选择选项或填写自定义文本",
                qi + 1
            ));
        }
    }
    Ok(())
}

/// 把逐题答案格式化为回填模型的文本，按题输出 `Q1【短标签】问题文本` + 一行回答说明。
pub fn format_answers_for_model(question: &Value, answers: &[AnswerItem], status: &str) -> String {
    let Some(questions) = question.get("questions").and_then(Value::as_array) else {
        return String::new();
    };
    let mut lines = Vec::new();
    for (qi, q) in questions.iter().enumerate() {
        let qid = q.get("id").and_then(Value::as_str).unwrap_or("");
        let header = q.get("header").and_then(Value::as_str).unwrap_or("问题");
        let prompt = q.get("prompt").and_then(Value::as_str).unwrap_or("");
        let options = q
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let label_of = |oid: &str| -> Option<(String, String)> {
            options
                .iter()
                .find(|o| o.get("id").and_then(Value::as_str) == Some(oid))
                .map(|o| {
                    (
                        o.get("label")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        o.get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    )
                })
        };
        lines.push(format!("Q{}【{}】{}", qi + 1, header, prompt));
        let answer_line = if status == "skipped" {
            "回答：已跳过".to_string()
        } else if status == "expired" {
            let first = options
                .first()
                .and_then(|o| o.get("label").and_then(Value::as_str))
                .unwrap_or("");
            format!("回答：超时默认：{first}")
        } else {
            let mut segments = Vec::new();
            if let Some(ans) = answers.iter().find(|a| a.question_id == qid) {
                for oid in &ans.selected_option_ids {
                    match label_of(oid) {
                        Some((label, desc)) if !desc.trim().is_empty() => {
                            segments.push(format!("选项 {label}（{desc}）"));
                        }
                        Some((label, _)) => segments.push(format!("选项 {label}")),
                        None => segments.push(format!("选项 {oid}")),
                    }
                }
                if let Some(custom) = ans
                    .custom_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                {
                    segments.push(format!("其他：{custom}"));
                }
            }
            if segments.is_empty() {
                "回答：未作答".to_string()
            } else {
                format!("回答：{}", segments.join("；"))
            }
        };
        lines.push(answer_line);
    }
    lines.join("\n")
}

/// 生成提问卡片的历史摘要（供后续追问注入历史对话）。
///
/// 兼容多问题卡片（读取已保存的 `answers`）与旧单问题卡片
/// （`selected_option_id` / `custom_text` 匹配 label）；未回答时返回 `None`。
pub fn summarize_question_for_history(question: &Value) -> Option<String> {
    if let Some(questions) = question.get("questions").and_then(Value::as_array) {
        let answers = question.get("answers").and_then(Value::as_array)?;
        if answers.is_empty() {
            return None;
        }
        let mut overall = Vec::new();
        let mut detail = Vec::new();
        for ans in answers {
            let Some(qid) = ans.get("question_id").and_then(Value::as_str) else {
                continue;
            };
            let options = questions
                .iter()
                .find(|q| q.get("id").and_then(Value::as_str) == Some(qid))
                .and_then(|q| q.get("options"))
                .and_then(Value::as_array);
            let mut texts = Vec::new();
            let selected = ans
                .get("selected_option_ids")
                .or_else(|| ans.get("option_ids"))
                .and_then(Value::as_array);
            if let Some(selected) = selected {
                for oid in selected.iter().filter_map(Value::as_str) {
                    let label = options
                        .and_then(|opts| {
                            opts.iter()
                                .find(|o| o.get("id").and_then(Value::as_str) == Some(oid))
                        })
                        .and_then(|o| o.get("label").and_then(Value::as_str))
                        .unwrap_or(oid);
                    texts.push(label.to_string());
                }
            }
            if let Some(custom) = ans
                .get("custom_text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty())
            {
                texts.push(format!("其他：{custom}"));
            }
            if texts.is_empty() {
                continue;
            }
            let answer_text = texts.join("、");
            detail.push(format!("{qid}: {answer_text}"));
            overall.push(answer_text);
        }
        if detail.is_empty() {
            return None;
        }
        return Some(format!(
            "问题：{}（{}）",
            overall.join("；"),
            detail.join("；")
        ));
    }

    // 旧单问题卡片：selected_option_id 匹配 label，或直接使用 custom_text。
    let selected = question
        .get("selected_option_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut parts = Vec::new();
    if let Some(oid) = selected {
        let label = question
            .get("options")
            .and_then(Value::as_array)
            .and_then(|opts| {
                opts.iter()
                    .find(|o| o.get("id").and_then(Value::as_str) == Some(oid))
                    .and_then(|o| o.get("label").and_then(Value::as_str))
            })
            .unwrap_or(oid);
        parts.push(label.to_string());
    }
    if let Some(custom) = question
        .get("custom_text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push(format!("其他：{custom}"));
    }
    if parts.is_empty() {
        return None;
    }
    Some(format!("问题：{}", parts.join("；")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_args() -> serde_json::Value {
        json!({
            "questions": [
                {
                    "question": "初版希望优先交付什么？",
                    "header": "交付重点",
                    "multiSelect": false,
                    "options": [
                        { "label": "前端原型", "description": "先出可交互原型" },
                        { "label": "后端接口", "description": "先定义接口契约" },
                        { "label": "设计文档", "description": "先定架构与数据流" }
                    ]
                },
                {
                    "question": "需要哪些配套产出？",
                    "header": "配套产出",
                    "multiSelect": true,
                    "options": [
                        { "label": "设计文档", "description": "架构与接口说明" },
                        { "label": "测试用例", "description": "核心流程测试" },
                        { "label": "部署脚本", "description": "一键启动与发布" }
                    ]
                }
            ]
        })
    }

    #[test]
    fn parse_questions_rejects_limits() {
        // 缺少 questions 数组
        assert!(parse_questions(&json!({})).is_err());
        // 0 个问题
        assert!(parse_questions(&json!({ "questions": [] })).is_err());
        // 5 个问题
        let one = json!({
            "question": "问题文本",
            "header": "标签",
            "options": [
                { "label": "A", "description": "" },
                { "label": "B", "description": "" }
            ]
        });
        let five = json!({ "questions": [one.clone(), one.clone(), one.clone(), one.clone(), one.clone()] });
        assert!(parse_questions(&five).is_err());
        // 1 个选项
        let one_option = json!({
            "questions": [{
                "question": "问题文本",
                "options": [{ "label": "A", "description": "" }]
            }]
        });
        assert!(parse_questions(&one_option).is_err());
        // 5 个选项
        let five_options = json!({
            "questions": [{
                "question": "问题文本",
                "options": [
                    { "label": "A" }, { "label": "B" }, { "label": "C" },
                    { "label": "D" }, { "label": "E" }
                ]
            }]
        });
        assert!(parse_questions(&five_options).is_err());
        // 空 question
        let empty_question = json!({
            "questions": [{
                "question": "   ",
                "options": [{ "label": "A" }, { "label": "B" }]
            }]
        });
        assert!(parse_questions(&empty_question).is_err());
        // 合法 2 问 3 选
        let parsed = parse_questions(&sample_args()).expect("valid questions");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].prompt, "初版希望优先交付什么？");
        assert_eq!(parsed[0].header, "交付重点");
        assert!(!parsed[0].multi_select);
        assert_eq!(parsed[0].options.len(), 3);
        assert_eq!(parsed[0].options[0].label, "前端原型");
        assert_eq!(parsed[0].options[0].description, "先出可交互原型");
        assert!(parsed[1].multi_select);
        assert_eq!(parsed[1].options.len(), 3);
    }

    #[test]
    fn build_question_payload_assigns_ids_and_multi_select() {
        let questions = parse_questions(&sample_args()).expect("valid questions");
        let payload = build_question_payload(&questions, "2026-01-01T00:00:00.000Z");
        assert_eq!(payload["status"], "waiting");
        assert_eq!(payload["allow_custom"], true);
        assert_eq!(payload["auto_continue_at"], "2026-01-01T00:00:00.000Z");
        let qs = payload["questions"].as_array().expect("questions array");
        assert_eq!(qs.len(), 2);
        assert_eq!(qs[0]["id"], "q1");
        assert_eq!(qs[0]["header"], "交付重点");
        assert_eq!(qs[0]["multi_select"], false);
        assert_eq!(qs[0]["prompt"], "初版希望优先交付什么？");
        let opts = qs[0]["options"].as_array().unwrap();
        assert_eq!(opts.len(), 3);
        assert_eq!(opts[0]["id"], "opt_1");
        assert_eq!(opts[0]["label"], "前端原型");
        assert_eq!(opts[0]["description"], "先出可交互原型");
        assert_eq!(opts[2]["id"], "opt_3");
        assert_eq!(qs[1]["id"], "q2");
        assert_eq!(qs[1]["multi_select"], true);
        assert_eq!(qs[1]["options"][1]["id"], "opt_2");
    }

    #[test]
    fn validate_answers_checks_required_and_ids() {
        let questions = parse_questions(&sample_args()).unwrap();
        let payload = build_question_payload(&questions, "t");
        let item = |qid: &str, opts: &[&str], custom: Option<&str>| AnswerItem {
            question_id: qid.to_string(),
            selected_option_ids: opts.iter().map(|s| s.to_string()).collect(),
            custom_text: custom.map(str::to_string),
        };

        // 漏答第 2 题
        assert!(validate_answers(&payload, &[item("q1", &["opt_1"], None)]).is_err());
        // 未知 question_id
        assert!(
            validate_answers(
                &payload,
                &[
                    item("q1", &["opt_1"], None),
                    item("q2", &["opt_1"], None),
                    item("q9", &["opt_1"], None)
                ]
            )
            .is_err()
        );
        // 未知 option_id
        assert!(
            validate_answers(
                &payload,
                &[item("q1", &["opt_99"], None), item("q2", &["opt_1"], None)]
            )
            .is_err()
        );
        // 单选给 2 个
        assert!(
            validate_answers(
                &payload,
                &[
                    item("q1", &["opt_1", "opt_2"], None),
                    item("q2", &["opt_1"], None)
                ]
            )
            .is_err()
        );
        // 无选项且无自定义文本
        assert!(
            validate_answers(
                &payload,
                &[item("q1", &[], None), item("q2", &["opt_1"], None)]
            )
            .is_err()
        );
        // 多选给 2 个 → Ok
        assert!(
            validate_answers(
                &payload,
                &[
                    item("q1", &["opt_1"], None),
                    item("q2", &["opt_1", "opt_2"], None)
                ]
            )
            .is_ok()
        );
        // 自定义文本 Ok
        assert!(
            validate_answers(
                &payload,
                &[
                    item("q1", &[], Some("都要，先出原型")),
                    item("q2", &["opt_3"], Some("再加 CI"))
                ]
            )
            .is_ok()
        );
    }

    #[test]
    fn format_answers_includes_labels_descriptions_and_custom() {
        let questions = parse_questions(&sample_args()).unwrap();
        let payload = build_question_payload(&questions, "t");
        let answers = vec![
            AnswerItem {
                question_id: "q1".into(),
                selected_option_ids: vec!["opt_1".into()],
                custom_text: Some("补充说明".into()),
            },
            AnswerItem {
                question_id: "q2".into(),
                selected_option_ids: vec!["opt_1".into(), "opt_2".into()],
                custom_text: None,
            },
        ];
        let text = format_answers_for_model(&payload, &answers, "answered");
        assert!(
            text.contains("Q1【交付重点】初版希望优先交付什么？"),
            "{text}"
        );
        assert!(text.contains("前端原型"), "{text}");
        assert!(text.contains("先出可交互原型"), "{text}");
        assert!(text.contains("其他：补充说明"), "{text}");
        assert!(text.contains("Q2【配套产出】需要哪些配套产出？"), "{text}");
        assert!(text.contains("设计文档"), "{text}");
        assert!(text.contains("架构与接口说明"), "{text}");
        assert!(text.contains("测试用例"), "{text}");

        let skipped = format_answers_for_model(&payload, &[], "skipped");
        assert!(skipped.contains("已跳过"), "{skipped}");
        let expired = format_answers_for_model(&payload, &[], "expired");
        assert!(expired.contains("超时默认：前端原型"), "{expired}");
    }

    #[test]
    fn summarize_question_for_history_supports_multi_and_legacy() {
        let questions = parse_questions(&sample_args()).unwrap();
        let mut payload = build_question_payload(&questions, "t");
        // 等待中 → None
        assert!(summarize_question_for_history(&payload).is_none());
        payload["status"] = json!("answered");
        payload["answers"] = json!([
            { "question_id": "q1", "selected_option_ids": ["opt_1"], "custom_text": null },
            { "question_id": "q2", "selected_option_ids": ["opt_1", "opt_2"], "custom_text": "补充" }
        ]);
        let summary = summarize_question_for_history(&payload).expect("multi summary");
        assert!(summary.contains("问题："), "{summary}");
        assert!(summary.contains("q1: 前端原型"), "{summary}");
        assert!(summary.contains("设计文档"), "{summary}");
        assert!(summary.contains("其他：补充"), "{summary}");

        // 旧单问题卡
        let legacy = json!({
            "prompt": "优先交付什么？",
            "options": [
                { "id": "opt_runnable", "label": "先做可运行版本" },
                { "id": "opt_prototype", "label": "前端原型 + 后端代码" }
            ],
            "status": "answered",
            "selected_option_id": "opt_prototype"
        });
        let legacy_summary = summarize_question_for_history(&legacy).expect("legacy summary");
        assert!(
            legacy_summary.contains("前端原型 + 后端代码"),
            "{legacy_summary}"
        );
        // 旧单问题自定义文本
        let legacy_custom = json!({
            "prompt": "优先交付什么？",
            "options": [{ "id": "opt_runnable", "label": "先做可运行版本" }],
            "status": "answered",
            "custom_text": "只做演示脚本"
        });
        let custom_summary = summarize_question_for_history(&legacy_custom).expect("legacy custom");
        assert!(custom_summary.contains("只做演示脚本"), "{custom_summary}");
        // 旧单问题未回答 → None
        let waiting = json!({ "prompt": "优先交付什么？", "options": [], "status": "waiting" });
        assert!(summarize_question_for_history(&waiting).is_none());
    }
}
