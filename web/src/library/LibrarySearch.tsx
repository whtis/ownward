import { useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";

interface LibrarySearchProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
}

export function LibrarySearch({ label, value, onChange, onEnter }: LibrarySearchProps) {
  const input = useRef<HTMLInputElement>(null);
  // 拼音选字期间保留输入法的原文，确认后才筛选列表。
  const [composing, setComposing] = useState<string | null>(null);
  const clear = () => {
    setComposing(null);
    onChange("");
    input.current?.focus();
  };

  return (
    <div class="lib-search-box">
      <label>
        <svg class="lib-ic" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
          <circle cx="8.8" cy="8.8" r="5.2" />
          <path d="m13 13 3.8 3.8" />
        </svg>
        <input
          ref={input}
          type="search"
          class="lib-search-in"
          value={composing ?? value}
          placeholder={label + "…"}
          aria-label={label}
          spellcheck={false}
          autocomplete="off"
          enterkeyhint="search"
          onInput={(e) => {
            if ((e as InputEvent).isComposing) setComposing(e.currentTarget.value);
            else onChange(e.currentTarget.value);
          }}
          onCompositionEnd={(e) => {
            setComposing(null);
            onChange(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.isComposing) return;
            if (e.key === "Escape" && value) {
              e.preventDefault();
              clear();
            } else if (e.key === "Enter" && onEnter && value.trim()) {
              e.preventDefault();
              onEnter();
            }
          }}
        />
      </label>
      {value && <button type="button" class="lib-search-clear" aria-label={t("清空搜索")} onClick={clear}>×</button>}
    </div>
  );
}
