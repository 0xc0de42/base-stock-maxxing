"use client";
import { useState, type CSSProperties } from "react";
import { DESIGN_DEFAULTS, type DesignConfig } from "./config";
import { DESIGN_KNOBS } from "./knobs";

// Team-facing tool, hidden in release, so its labels are not translated.
export function DesignPanel({
  value,
  onChange,
}: {
  value: DesignConfig;
  onChange: (next: DesignConfig) => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const keys = Object.keys(DESIGN_DEFAULTS) as Array<keyof DesignConfig>;
  const changed = keys.filter((key) => value[key] !== DESIGN_DEFAULTS[key]);
  const knobs = DESIGN_KNOBS.flatMap((group) => group.items);
  const set = (key: keyof DesignConfig, next: unknown) =>
    onChange({ ...value, [key]: next } as DesignConfig);
  const show = (key: keyof DesignConfig, v: unknown) => {
    const knob = knobs.find((item) => item.key === key);
    if (!knob) return String(v);
    if (knob.kind === "choice")
      return knob.options.find((option) => option[0] === v)?.[1] ?? String(v);
    if (knob.kind === "toggle") return v ? "On" : "Off";
    return `${v}${knob.unit}`;
  };
  const json = `const DESIGN_DEFAULTS: DesignConfig = ${JSON.stringify(value, null, 2)};`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setShowJson(true);
    }
  };
  const mono = "'JetBrains Mono', ui-monospace, monospace";
  const chip: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    padding: "0 8px",
    border: "1.5px solid var(--fusion-ctrl)",
    background: "transparent",
    color: "var(--fusion-fg)",
    fontFamily: mono,
    fontSize: 11,
    cursor: "pointer",
  };
  const action: CSSProperties = {
    flex: 1,
    height: 36,
    border: "2px solid var(--fusion-line)",
    background: "transparent",
    color: "var(--fusion-fg)",
    fontFamily: mono,
    fontSize: 11,
    fontWeight: 800,
    letterSpacing: ".06em",
    cursor: "pointer",
  };
  return (
    <div
      data-fusion-panel=""
      style={{
        position: "fixed",
        left: 12,
        bottom: 12,
        zIndex: 60,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 10,
        fontFamily: mono,
      }}
    >
      {open ? (
        <div
          role="dialog"
          aria-label="Design knobs"
          style={{
            width: 340,
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "calc(100vh - 90px)",
            overflowY: "auto",
            background: "var(--fusion-surface)",
            color: "var(--fusion-fg)",
            border: "2px solid var(--fusion-line)",
            boxShadow: "var(--fusion-s6x) var(--fusion-s6y) 0 var(--fusion-shadow)",
          }}
        >
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "12px 14px",
              background: "var(--fusion-surface)",
              borderBottom: "2px solid var(--fusion-line)",
            }}
          >
            <span
              style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".08em" }}
            >
              DESIGN KNOBS
            </span>
            <span
              style={{
                fontSize: 11,
                color: changed.length ? "var(--fusion-accent)" : "var(--fusion-muted)",
              }}
            >
              {changed.length
                ? `${changed.length} changed`
                : "Shipped defaults"}
            </span>
          </div>
          {DESIGN_KNOBS.map((group) => (
            <div
              key={group.group}
              style={{
                padding: "12px 14px 14px",
                borderBottom: "1px solid var(--fusion-box)",
              }}
            >
              <p
                style={{
                  margin: "0 0 10px",
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: ".12em",
                  textTransform: "uppercase",
                  color: "var(--fusion-dim)",
                }}
              >
                {group.group}
              </p>
              <div style={{ display: "grid", gap: 14 }}>
                {group.items.map((knob) => {
                  const current = value[knob.key];
                  const dirty = current !== DESIGN_DEFAULTS[knob.key];
                  return (
                    <div key={knob.key} style={{ display: "grid", gap: 6 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          fontSize: 12,
                        }}
                      >
                        <span
                          aria-hidden="true"
                          style={{
                            width: 8,
                            height: 8,
                            flex: "none",
                            background: dirty
                              ? "var(--fusion-accent)"
                              : "transparent",
                            border: dirty ? "0" : "1px solid var(--fusion-box)",
                          }}
                        />
                        <span
                          style={{
                            fontFamily: "Archivo, system-ui, sans-serif",
                            fontWeight: 700,
                          }}
                        >
                          {knob.label}
                        </span>
                        <span
                          style={{
                            marginLeft: "auto",
                            fontSize: 11,
                            color: dirty ? "var(--fusion-accent)" : "var(--fusion-muted)",
                          }}
                        >
                          {show(knob.key, current)}
                        </span>
                        {dirty ? (
                          <button
                            type="button"
                            onClick={() =>
                              set(knob.key, DESIGN_DEFAULTS[knob.key])
                            }
                            title={`Reset to ${show(knob.key, DESIGN_DEFAULTS[knob.key])}`}
                            aria-label={`Reset ${knob.label}`}
                            style={{
                              ...chip,
                              minHeight: 22,
                              padding: "0 6px",
                              fontSize: 10,
                            }}
                          >
                            RESET
                          </button>
                        ) : null}
                      </div>
                      {knob.key === "texture" && knob.kind === "choice" ? (
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                            gap: 6,
                          }}
                        >
                          {knob.options.map(([id, text]) => (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={current === id}
                              onClick={() => set(knob.key, id)}
                              title={text}
                              style={{
                                display: "grid",
                                gap: 4,
                                padding: 3,
                                border:
                                  current === id
                                    ? "2px solid var(--fusion-accent)"
                                    : "1.5px solid var(--fusion-ctrl)",
                                background: "transparent",
                                color: "var(--fusion-fg)",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <span
                                aria-hidden="true"
                                data-fusion-swatch={id}
                                style={{
                                  display: "block",
                                  height: 42,
                                  backgroundColor: "var(--fusion-bg)",
                                  overflow: "hidden",
                                }}
                              />
                              <span
                                style={{
                                  fontFamily: mono,
                                  fontSize: 10,
                                  lineHeight: 1.2,
                                  padding: "0 2px 2px",
                                }}
                              >
                                {text}
                              </span>
                            </button>
                          ))}
                        </div>
                      ) : knob.kind === "range" ? (
                        <input
                          type="range"
                          aria-label={knob.label}
                          min={knob.min}
                          max={knob.max}
                          step={knob.step}
                          value={Number(current)}
                          onChange={(event) =>
                            set(knob.key, Number(event.target.value))
                          }
                          style={{
                            width: "100%",
                            accentColor: "var(--fusion-accent)",
                          }}
                        />
                      ) : (
                        <div
                          style={{ display: "flex", flexWrap: "wrap", gap: 4 }}
                        >
                          {(knob.kind === "toggle"
                            ? [
                                [true, "On"],
                                [false, "Off"],
                              ]
                            : (knob.options as Array<
                                [string | boolean, string, string?]
                              >)
                          ).map(([id, text, swatch]) => (
                            <button
                              key={String(id)}
                              type="button"
                              aria-pressed={current === id}
                              onClick={() => set(knob.key, id)}
                              style={chip}
                            >
                              {typeof swatch === "string" ? (
                                <span
                                  aria-hidden="true"
                                  style={{
                                    width: 12,
                                    height: 12,
                                    background: swatch,
                                    border: "1px solid var(--fusion-fg)",
                                  }}
                                />
                              ) : null}
                              {text}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          <div style={{ display: "grid", gap: 10, padding: "12px 14px 14px" }}>
            <p
              style={{
                margin: 0,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: ".12em",
                color: "var(--fusion-dim)",
              }}
            >
              CHANGES FROM DEFAULTS
            </p>
            {changed.length ? (
              <div style={{ display: "grid", gap: 4, fontSize: 11 }}>
                {changed.map((key) => (
                  <div
                    key={key}
                    style={{ display: "flex", flexWrap: "wrap", gap: 6 }}
                  >
                    <span style={{ color: "var(--fusion-muted)" }}>{key}</span>
                    <span
                      style={{
                        color: "var(--fusion-dim)",
                        textDecoration: "line-through",
                      }}
                    >
                      {show(key, DESIGN_DEFAULTS[key])}
                    </span>
                    <span aria-hidden="true">→</span>
                    <span style={{ color: "var(--fusion-accent)" }}>
                      {show(key, value[key])}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 11, color: "var(--fusion-muted)" }}>
                None. This is what ships.
              </p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                onClick={() => void copy()}
                style={{
                  ...action,
                  background: "var(--fusion-accent)",
                  color: "#0C0E09",
                  borderColor: "#0C0E09",
                }}
              >
                {copied ? "COPIED" : "COPY CONFIG"}
              </button>
              <button
                type="button"
                onClick={() => onChange(DESIGN_DEFAULTS)}
                disabled={!changed.length}
                style={{ ...action, opacity: changed.length ? 1 : 0.4 }}
              >
                RESET ALL
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowJson(!showJson)}
              style={{ ...chip, justifyContent: "center" }}
            >
              {showJson ? "HIDE CONFIG" : "SHOW CONFIG"}
            </button>
            {showJson ? (
              <textarea
                readOnly
                value={json}
                aria-label="Design config"
                onFocus={(event) => event.currentTarget.select()}
                style={{
                  width: "100%",
                  minHeight: 180,
                  boxSizing: "border-box",
                  padding: 8,
                  border: "1.5px solid var(--fusion-ctrl)",
                  background: "var(--fusion-surface2)",
                  color: "var(--fusion-fg)",
                  fontFamily: mono,
                  fontSize: 11,
                  lineHeight: 1.45,
                  resize: "vertical",
                }}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        style={{
          height: 40,
          padding: "0 14px",
          background: "var(--fusion-accent)",
          color: "#0C0E09",
          border: "2px solid #0C0E09",
          boxShadow: "var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg)",
          fontFamily: mono,
          fontSize: 12,
          fontWeight: 800,
          letterSpacing: ".06em",
          cursor: "pointer",
        }}
      >
        {open ? "CLOSE" : "DESIGN"}
        {changed.length ? ` · ${changed.length}` : ""}
      </button>
    </div>
  );
}
