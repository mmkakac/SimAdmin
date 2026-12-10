use chrono::{DateTime, Datelike, NaiveTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatcherOperator {
    Always,
    Contains,
    NotContains,
    Equals,
    Regex,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleMatcher {
    #[serde(default)]
    pub field: String,
    #[serde(default = "default_operator")]
    pub operator: MatcherOperator,
    /// 单值匹配内容：老配置与单关键词场景继续使用，保证向后兼容。
    #[serde(default)]
    pub value: String,
    /// 多关键词匹配内容。非空时优先使用，任一关键词命中即视为匹配。
    #[serde(default)]
    pub values: Vec<String>,
}

impl RuleMatcher {
    /// 返回实际用于匹配的关键词列表（去掉首尾空白与空串）。
    /// `values` 非空时用 `values`，否则回退到单值 `value`。
    pub fn keywords(&self) -> Vec<String> {
        let source: Vec<String> = if self.values.iter().any(|item| !item.trim().is_empty()) {
            self.values.clone()
        } else {
            vec![self.value.clone()]
        };
        source
            .into_iter()
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect()
    }
}

fn default_operator() -> MatcherOperator {
    MatcherOperator::Always
}

pub fn evaluate_rule_matcher(field_value: &str, operator: MatcherOperator, expected: &str) -> bool {
    evaluate_rule_matcher_multi(field_value, operator, &[expected.to_string()])
}

/// 多关键词版本：`Contains` / `Equals` / `Regex` 为「任一关键词命中」，
/// `NotContains` 为「所有关键词都未命中」，关键词列表为空时视为不限制。
pub fn evaluate_rule_matcher_multi(
    field_value: &str,
    operator: MatcherOperator,
    keywords: &[String],
) -> bool {
    let keywords: Vec<&str> = keywords
        .iter()
        .map(|item| item.trim())
        .filter(|item| !item.is_empty())
        .collect();
    match operator {
        MatcherOperator::Always => true,
        MatcherOperator::Contains => {
            keywords.is_empty()
                || keywords.iter().any(|keyword| {
                    field_value
                        .to_lowercase()
                        .contains(&keyword.to_lowercase())
                })
        }
        MatcherOperator::NotContains => {
            keywords.is_empty()
                || keywords.iter().all(|keyword| {
                    !field_value
                        .to_lowercase()
                        .contains(&keyword.to_lowercase())
                })
        }
        MatcherOperator::Equals => {
            keywords.is_empty() || keywords.iter().any(|keyword| field_value.trim() == *keyword)
        }
        MatcherOperator::Regex => {
            keywords.is_empty()
                || keywords.iter().any(|keyword| {
                    regex_automata::meta::Regex::new(keyword)
                        .map(|re| re.is_match(field_value.as_bytes()))
                        .unwrap_or(false)
                })
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuietHoursSchedule {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub weekdays: Vec<u8>,
    #[serde(default)]
    pub start: String,
    #[serde(default)]
    pub end: String,
}

pub fn is_in_quiet_hours(schedules: &[QuietHoursSchedule], dt: &DateTime<Utc>) -> bool {
    let beijing_offset = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
    let local = dt.with_timezone(&beijing_offset);
    let weekday = local.weekday().number_from_monday() as u8;
    let current = local.time();

    schedules.iter().any(|schedule| {
        if !schedule.enabled || !schedule.weekdays.contains(&weekday) {
            return false;
        }
        let (Ok(start), Ok(end)) = (
            NaiveTime::parse_from_str(&schedule.start, "%H:%M"),
            NaiveTime::parse_from_str(&schedule.end, "%H:%M"),
        ) else {
            return false;
        };

        if start <= end {
            current >= start && current <= end
        } else {
            // 跨午夜
            current >= start || current <= end
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_evaluate_matcher() {
        assert!(evaluate_rule_matcher("hello world", MatcherOperator::Contains, "WORLD"));
        assert!(evaluate_rule_matcher("hello world", MatcherOperator::NotContains, "foo"));
        assert!(evaluate_rule_matcher("test", MatcherOperator::Equals, "test"));
        assert!(evaluate_rule_matcher("code is 123456", MatcherOperator::Regex, r"\d{6}"));
    }

    #[test]
    fn test_multi_keyword_matcher() {
        let keywords = vec!["银行".to_string(), "验证码".to_string()];
        assert!(evaluate_rule_matcher_multi(
            "【某银行】您的验证码是 1234",
            MatcherOperator::Contains,
            &keywords
        ));
        assert!(!evaluate_rule_matcher_multi(
            "外卖已送达",
            MatcherOperator::Contains,
            &keywords
        ));
        assert!(evaluate_rule_matcher_multi(
            "外卖已送达",
            MatcherOperator::NotContains,
            &keywords
        ));
        assert!(!evaluate_rule_matcher_multi(
            "您的验证码是 1234",
            MatcherOperator::NotContains,
            &keywords
        ));
        assert!(evaluate_rule_matcher_multi(
            "验证码",
            MatcherOperator::Equals,
            &keywords
        ));
        assert!(!evaluate_rule_matcher_multi(
            "验证码 1234",
            MatcherOperator::Equals,
            &keywords
        ));
    }

    #[test]
    fn test_matcher_keywords_fallback() {
        let single = RuleMatcher {
            field: "summary".to_string(),
            operator: MatcherOperator::Contains,
            value: " 验证码 ".to_string(),
            values: Vec::new(),
        };
        assert_eq!(single.keywords(), vec!["验证码".to_string()]);

        let multiple = RuleMatcher {
            values: vec![" 银行 ".to_string(), "".to_string(), "验证码".to_string()],
            ..single
        };
        assert_eq!(
            multiple.keywords(),
            vec!["银行".to_string(), "验证码".to_string()]
        );
    }
}
