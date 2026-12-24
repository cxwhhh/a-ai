"use client";
import { useState } from "react";
import "./AskCard.css";

/**
 * agent 的提问卡片（模型调用了 ask_user）。
 * 使用原生 form + fieldset + radio/checkbox 实现单选/多选与补充想法输入。
 * 已经回答过的（不是最后一轮）只显示问题，不能再点。
 */
export function AskCard(props: {
  question: string;
  options: string[];
  multiple?: boolean;
  /** 只有最后一轮、且 agent 没在运行时才能回答 */
  active: boolean;
  onAnswer(text: string): void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const options = [...new Set(props.options)];
  const noteLabel = options.length ? "补充想法（可选）" : "输入你的回答";
  const setChoice = (option: string, checked: boolean) => {
    setPicked((previous) => {
      if (!checked) return previous.filter((value) => value !== option);
      return props.multiple ? [...previous, option] : [option];
    });
  };
  const answer = [picked.join("、"), note.trim() && (picked.length ? `补充：${note.trim()}` : note.trim())].filter(Boolean).join("\n");
  const submit = () => {
    if (answer) props.onAnswer(answer);
  };

  return (
    <div className={`ask-card ${props.active ? "" : "done"}`}>
      <div className="ask-label">{props.active ? "需要你确认" : "已提问"}</div>
      {props.active ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <fieldset className="ask-question">
            <legend className="ask-q">{props.question}</legend>
            {options.length > 0 && (
              <div className="ask-opts">
                {options.map((option) => {
                  const checked = picked.includes(option);
                  return (
                    <label
                      key={option}
                      className="ask-opt"
                      data-checked={checked ? "" : undefined}
                      // 沿用原有双击快捷发送，直接提交这一个选项。
                      onDoubleClick={() => props.onAnswer(option)}
                    >
                      <input
                        type={props.multiple ? "checkbox" : "radio"}
                        name="answer"
                        value={option}
                        checked={checked}
                        className="ask-choice-input"
                        onChange={(e) => setChoice(option, e.currentTarget.checked)}
                        onClick={(e) => {
                          // 用户再次点当前单选项时可以清空选项，改成只写文字。
                          if (e.detail > 0 && !props.multiple && checked) setPicked([]);
                        }}
                      />
                      <span>{option}</span>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="ask-foot">
              <textarea
                className="ask-note"
                rows={1}
                value={note}
                aria-label={noteLabel}
                placeholder={noteLabel}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    if (!e.repeat) submit();
                  }
                }}
              />
              {/* 自由文字是独立补充字段，空选项时也按 A.ai 的规则提交。 */}
              <button type="button" className="ask-send" disabled={!answer} onClick={submit}>
                发送
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <div className="ask-q">{props.question}</div>
      )}
    </div>
  );
}

/** 从一轮的消息里找出“以 ask_user 结束”的那次提问 */
export function findAsk(steps: { role: string; toolCalls?: { name: string; arguments: string }[] }[]) {
  const last = [...steps].reverse().find((s) => s.role === "assistant");
  const c = last?.toolCalls?.find((t) => t.name === "ask_user");
  if (!c) return null;
  try {
    const a = JSON.parse(c.arguments || "{}");
    const options = Array.isArray(a.options) ? a.options.map(String).filter(Boolean) : [];
    return a.question ? { question: String(a.question), options, multiple: !!a.multiple } : null;
  } catch {
    return null;
  }
}
