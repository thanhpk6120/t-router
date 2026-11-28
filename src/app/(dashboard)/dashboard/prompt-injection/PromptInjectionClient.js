"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import Modal from "@/shared/components/Modal";
import Input from "@/shared/components/Input";
import ModelSelectModal from "@/shared/components/ModelSelectModal";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { nodePrefixById, displayBacking } from "@/shared/utils/friendlyBacking";
import { suggestVariantName } from "@/shared/utils/variantNames";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import { InjectionTester } from "./InjectExtras";

const API = "/api/prompt-injection";

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

// ModelSelectModal hands back a model object; be liberal in what we accept.
function modelPickValue(m) {
  if (typeof m === "string") return m;
  return m?.value || m?.name || m?.id || "";
}

// The original 9Router opens its model picker from a plain bordered
// "Select" button (see the CLI tools cards) — same pattern here.
const SELECT_BTN_CLASS =
  "shrink-0 cursor-pointer whitespace-nowrap rounded border border-border bg-surface px-2.5 py-2 text-xs text-text-main transition-colors hover:border-primary";

function entryText(entry) {
  if (!entry) return "";
  if (entry.mode === "chat") return (entry.turns || []).map((t) => t.content).join("\n");
  return entry.content || "";
}

function nextRole(turns) {
  if (!turns.length) return "user";
  return turns[turns.length - 1].role === "user" ? "assistant" : "user";
}

// One editor for one prompt. Two modes: a single system prompt, or a
// scripted chat whose turns are injected as fake history.
function InjectEditor({ initial, onSave, onClear, onCancel, saving, clearLabel }) {
  const [mode, setMode] = useState(initial?.mode || "single");
  const [content, setContent] = useState(initial?.content || "");
  const [turns, setTurns] = useState(
    initial?.mode === "chat" && initial.turns?.length
      ? initial.turns
      : [
          { role: "user", content: "" },
          { role: "assistant", content: "" },
        ]
  );
  const [position, setPosition] = useState(initial?.position || "append");
  const [enabled, setEnabled] = useState(initial?.enabled !== false);
  const [emptyWarn, setEmptyWarn] = useState(false);

  useEffect(() => {
    setMode(initial?.mode || "single");
    setContent(initial?.content || "");
    if (initial?.mode === "chat" && initial.turns?.length) setTurns(initial.turns);
    setPosition(initial?.position || "append");
    setEnabled(initial?.enabled !== false);
  }, [initial]);

  const setTurn = (i, content) =>
    setTurns((ts) => ts.map((t, j) => (j === i ? { ...t, content } : t)));
  const removeTurn = (i) => setTurns((ts) => ts.filter((_, j) => j !== i));
  const addTurn = () => setTurns((ts) => [...ts, { role: nextRole(ts), content: "" }]);

  const text = mode === "chat" ? turns.map((t) => t.content).join("\n") : content;

  const save = () => {
    // An empty save is meaningless: the server treats an empty entry as
    // "no injection", so the old entry would silently vanish while the UI
    // claimed "saved". Block it here and say what to do instead.
    const isEmpty =
      mode === "chat" ? turns.every((t) => !t.content.trim()) : !content.trim();
    if (isEmpty) {
      setEmptyWarn(true);
      return;
    }
    setEmptyWarn(false);
    if (mode === "chat") {
      onSave({ mode: "chat", turns: turns.filter((t) => t.content.trim()), position, enabled });
    } else {
      onSave({ mode: "single", content, position, enabled });
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex overflow-hidden rounded-lg border border-border text-sm">
          <button
            type="button"
            onClick={() => setMode("single")}
            className={`px-3 py-1.5 font-medium transition-colors ${
              mode === "single" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
            }`}
          >
            Single prompt
          </button>
          <button
            type="button"
            onClick={() => setMode("chat")}
            className={`px-3 py-1.5 font-medium transition-colors ${
              mode === "chat" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
            }`}
          >
            Chat script
          </button>
        </div>
        <span className="ml-auto text-xs text-text-muted">~{estimateTokens(text)} tokens</span>
      </div>

      {mode === "single" ? (
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={7}
          placeholder="Write the system prompt…"
          className="w-full rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[13px] leading-relaxed"
        />
      ) : (
        <>
          <div className="flex flex-col gap-2">
            {turns.map((t, i) => (
              <div key={i} className="flex items-start gap-2">
                <span
                  className={`mt-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                    t.role === "user" ? "bg-surface-3 text-text-muted" : "bg-primary/15 text-primary"
                  }`}
                  title={t.role === "user" ? "Your message" : "Bot reply"}
                >
                  <span className="material-symbols-outlined text-[16px]">
                    {t.role === "user" ? "person" : "smart_toy"}
                  </span>
                </span>
                <textarea
                  value={t.content}
                  onChange={(e) => setTurn(i, e.target.value)}
                  rows={3}
                  placeholder={t.role === "user" ? "Your message…" : "The bot's reply…"}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm leading-relaxed"
                />
                <button
                  type="button"
                  onClick={() => removeTurn(i)}
                  title="Remove turn"
                  className="mt-2 shrink-0 text-text-muted transition-colors hover:text-red-500"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={addTurn}
              className="rounded-lg border border-dashed border-border px-3 py-1.5 text-xs font-medium text-text-muted transition-colors hover:border-primary hover:text-primary"
            >
              + Add {nextRole(turns) === "user" ? "your message" : "bot reply"}
            </button>
            <span className="text-xs text-text-muted">
              Injected as past conversation, right before the real chat.
            </span>
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {mode === "single" && (
          <div className="flex overflow-hidden rounded-lg border border-border text-sm">
            <button
              type="button"
              onClick={() => setPosition("append")}
              className={`px-3 py-1.5 font-medium transition-colors ${
                position === "append" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Append
            </button>
            <button
              type="button"
              onClick={() => setPosition("prepend")}
              className={`px-3 py-1.5 font-medium transition-colors ${
                position === "prepend" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Prepend
            </button>
          </div>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-sm text-text-muted">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-4 w-4 accent-[var(--color-primary)]"
          />
          Enabled
        </label>
        <div className="ml-auto flex gap-2">
          {onCancel && (
            <Button variant="outline" size="sm" onClick={onCancel} disabled={saving}>
              Cancel
            </Button>
          )}
          {onClear && (
            <Button variant="dangerOutline" size="sm" onClick={onClear} disabled={saving}>
              {clearLabel || "Clear"}
            </Button>
          )}
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      {emptyWarn && (
        <p className="text-xs font-medium text-red-500">
          Write a prompt first — or use {clearLabel || "Clear"} to remove this injection.
        </p>
      )}
    </div>
  );
}

function SectionTitle({ icon, title, children, action, info }) {
  const [infoOpen, setInfoOpen] = useState(false);
  return (
    <div className="mb-1">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex flex-1 items-center gap-2 text-lg font-semibold">
          <span className="material-symbols-outlined text-primary">{icon}</span>
          {title}
        </h2>
        {info && (
          <button
            type="button"
            onClick={() => setInfoOpen(true)}
            aria-label="Info"
            title="Info"
            className="flex shrink-0 items-center justify-center p-1 text-text-muted transition-colors hover:text-text-main"
          >
            <span className="material-symbols-outlined text-[19px] leading-none">info</span>
          </button>
        )}
        {action}
      </div>
      {children && <p className="mt-1 text-sm text-text-muted">{children}</p>}
      {info && infoOpen && (
        <Modal isOpen onClose={() => setInfoOpen(false)} title={info.title} size="md" bodyClassName="p-4 sm:p-6">
          <div className="flex flex-col gap-3 text-sm leading-relaxed text-text-muted">
            {(info.paras || []).map((p, i) => (
              <p key={i}>{p}</p>
            ))}
            {info.bullets && (
              <ul className="flex list-disc flex-col gap-1 pl-5">
                {info.bullets.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

function EntryBadge({ entry }) {
  if (!entry) return null;
  return (
    <span className="rounded-md bg-surface-3 px-2 py-0.5 text-[11px] font-medium text-text-muted">
      {entry.mode === "chat" ? `Chat · ${entry.turns?.length || 0} turns` : "Single prompt"}
      {entry.enabled === false ? " · off" : ""}
    </span>
  );
}

const actionBtnClass =
  "flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5";

// Destructive action with a two-tap confirm: first tap arms it ("Sure?")
// for 3 seconds, second tap actually deletes. No modal, no surprises.
function ConfirmButton({ label, icon, onConfirm }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  if (armed) {
    return (
      <button
        type="button"
        onClick={onConfirm}
        className="flex items-center gap-1 rounded-md bg-red-500 px-2 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-600"
      >
        <span className="material-symbols-outlined text-[16px]">warning</span>
        Sure?
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => setArmed(true)}
      title="Delete — tap twice to confirm"
      className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
    >
      <span className="material-symbols-outlined text-[16px]">{icon}</span>
      {label}
    </button>
  );
}

// ------------------------------------------------------------ templates

function TemplateCard({ template, copiedId, onCopy, onEdit, onDelete, usageCount = 0 }) {
  const isCopied = copiedId === `tpl:${template.id}`;
  return (
    <Card padding="sm" className="w-[62vw] max-w-[260px] shrink-0 sm:w-[260px]">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
            style={{ backgroundColor: "#C084FC26", color: "#C084FC" }}
          >
            <span className="material-symbols-outlined text-[18px]">bookmarks</span>
          </span>
          <p className="min-w-0 flex-1 truncate text-sm font-semibold">{template.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pl-10">
          {template.builtin && (
            <span className="shrink-0 rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-400">
              Built-in
            </span>
          )}
          <EntryBadge entry={template} />
        </div>
        <p className="line-clamp-3 whitespace-pre-wrap text-[13px] leading-relaxed text-text-muted">
          {entryText(template)}
        </p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-text-muted">
          <span>
            ~{estimateTokens(entryText(template))} tokens
          </span>
          {usageCount > 0 && (
            <span>
              Used by {usageCount} {usageCount === 1 ? "injection" : "injections"}
            </span>
          )}
        </div>
        <div className="flex items-center justify-end gap-1 border-t border-border-subtle pt-2">
          <button
            type="button"
            onClick={onCopy}
            title="Copy prompt text"
            className={`${actionBtnClass} ${isCopied ? "text-emerald-500 hover:text-emerald-500" : ""}`}
          >
            <span className="material-symbols-outlined text-[18px]">{isCopied ? "check" : "content_copy"}</span>
          </button>
          {!template.builtin && (
            <>
              <button type="button" onClick={onEdit} title={translate("Edit template")} className={actionBtnClass}>
                <span className="material-symbols-outlined text-[18px]">edit</span>
              </button>
              <ConfirmButton label="" icon="delete" onConfirm={onDelete} />
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

function TemplateCarousel({ templates, copiedId, onCopy, onEdit, onDelete, usageCount }) {
  const trackRef = useRef(null);
  const [active, setActive] = useState(0);
  const step = () => {
    const track = trackRef.current;
    if (!track || !track.children.length) return 280;
    return track.children[0].getBoundingClientRect().width + 12;
  };
  const scrollTo = (i) => {
    const track = trackRef.current;
    if (!track) return;
    const idx = Math.min(Math.max(0, i), templates.length - 1);
    track.scrollTo({ left: idx * step(), behavior: "smooth" });
    setActive(idx);
  };
  const onScroll = () => {
    const track = trackRef.current;
    if (!track) return;
    setActive(Math.min(templates.length - 1, Math.round(track.scrollLeft / step())));
  };
  return (
    <div className="flex flex-col gap-3">
      <div ref={trackRef} onScroll={onScroll} className="pi-carousel -mx-1 flex gap-3 overflow-x-auto px-1 pb-5 pt-1">
        {templates.map((t) => (
          <TemplateCard
            key={t.id}
            template={t}
            copiedId={copiedId}
            onCopy={() => onCopy(t)}
            onEdit={() => onEdit(t)}
            onDelete={() => onDelete(t)}
            usageCount={usageCount(t)}
          />
        ))}
      </div>
      {templates.length > 1 && (
        <div className="flex items-center gap-3">
          <span className="text-xs text-text-muted">Swipe to view all</span>
          <span className="flex-1" />
          <div className="flex items-center gap-1.5">
            {templates.map((t, i) => (
              <button
                key={t.id}
                type="button"
                aria-label={`Template ${i + 1}`}
                onClick={() => scrollTo(i)}
                className={`h-2 rounded-full transition-all ${i === active ? "w-5 bg-primary" : "w-2 bg-surface-3"}`}
              />
            ))}
          </div>
          <button
            type="button"
            aria-label="Previous templates"
            onClick={() => scrollTo(active - 1)}
            className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface text-text-muted transition-colors hover:text-text-main"
          >
            <span className="material-symbols-outlined text-[18px]">chevron_left</span>
          </button>
          <button
            type="button"
            aria-label="Next templates"
            onClick={() => scrollTo(active + 1)}
            className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface text-text-muted transition-colors hover:text-text-main"
          >
            <span className="material-symbols-outlined text-[18px]">chevron_right</span>
          </button>
        </div>
      )}
    </div>
  );
}

// Template editor: a name + the prompt itself. Nothing else — a template
// is library content, not a live setting.
function TemplateModal({ template, onClose, onSave, saving }) {
  const isNew = !template?.id;
  const [name, setName] = useState(template?.name || "");
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={isNew ? "New template" : "Edit template"}
      size="lg"
      bodyClassName="p-4 sm:p-6"
    >
      <div className="flex flex-col gap-4">
        <Input
          label="Template name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Persona — Friendly"
        />
        <InjectEditor
          key={template?.id || "new"}
          initial={template || null}
          saving={saving}
          onSave={(fields) => onSave({ id: template?.id, name: name.trim(), ...fields })}
        />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------ rules (multi-model, multi-key)

function RuleCard({ rule, index, total, templates, keys, keyName, onMove, onToggle, onEdit, onDelete }) {
  const tpl = rule.templateId ? templates.find((t) => t.id === rule.templateId) : null;
  const isLive = !!rule.templateId;
  const promptText = isLive
    ? (tpl ? entryText(tpl) : "(Template not found)")
    : entryText(rule);
  const models = Array.isArray(rule.models) ? rule.models : ["*"];
  const apiKeys = Array.isArray(rule.apiKeys) ? rule.apiKeys : ["*"];
  const isAllModels = models.includes("*");
  const isAllKeys = apiKeys.includes("*");

  return (
    <Card padding="sm" className={rule.enabled === false ? "opacity-60" : ""}>
      <div className="flex items-start gap-3">
        {/* Reordering handles */}
        <div className="flex flex-col items-center gap-0.5 pt-0.5">
          <button
            type="button"
            disabled={index === 0}
            onClick={() => onMove(index, -1)}
            title="Move up in order"
            className="flex h-5 w-5 items-center justify-center rounded text-text-muted hover:bg-black/5 hover:text-text-main disabled:opacity-20 dark:hover:bg-white/5"
          >
            <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
          </button>
          <span className="text-[11px] font-mono font-bold text-text-muted">#{index + 1}</span>
          <button
            type="button"
            disabled={index >= total - 1}
            onClick={() => onMove(index, 1)}
            title="Move down in order"
            className="flex h-5 w-5 items-center justify-center rounded text-text-muted hover:bg-black/5 hover:text-text-main disabled:opacity-20 dark:hover:bg-white/5"
          >
            <span className="material-symbols-outlined text-[16px]">arrow_downward</span>
          </button>
        </div>

        {/* Content & Details */}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 font-semibold text-sm break-words">{rule.name || "Untitled Rule"}</p>
            {isLive ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-500 dark:bg-blue-500/20">
                <span className="material-symbols-outlined text-[13px]">sync</span>
                Live: {tpl ? tpl.name : "Missing template"}
              </span>
            ) : (
              <span className="rounded-md bg-surface-3 px-2 py-0.5 text-[11px] font-medium text-text-muted">
                Custom · {rule.mode === "chat" ? `${rule.turns?.length || 0} turns` : "Single"}
              </span>
            )}
            <span className="rounded-md bg-surface-3 px-2 py-0.5 text-[11px] font-mono text-text-muted uppercase">
              {rule.position || "prepend"}
            </span>
            {rule.enabled === false && (
              <span className="rounded-md bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-500">
                Disabled
              </span>
            )}
          </div>

          {/* Targets: Models & Keys */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-text-muted text-[11px]">Models:</span>
            {isAllModels ? (
              <span className="rounded bg-brand-500/10 px-1.5 py-0.5 text-[11px] font-medium text-brand-500">
                All models (*)
              </span>
            ) : (
              models.map((m) => (
                <span key={m} className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-text-main">
                  {m}
                </span>
              ))
            )}
            <span className="ml-2 text-text-muted text-[11px]">Keys:</span>
            {isAllKeys ? (
              <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-500">
                All keys (*)
              </span>
            ) : (
              apiKeys.map((k) => (
                <span key={k} className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-text-main">
                  {keyName(k)}
                </span>
              ))
            )}
          </div>

          {/* Snippet */}
          <p className="line-clamp-2 text-xs text-text-muted">
            {promptText || "(Empty content)"}
          </p>

          <div className="flex flex-wrap items-center gap-1 pt-1">
            <span className="text-xs text-text-muted">
              ~{estimateTokens(promptText)} tokens
            </span>
            <span className="flex-1" />
            <button
              type="button"
              onClick={onToggle}
              title={rule.enabled === false ? "Enable rule" : "Disable rule"}
              className={actionBtnClass}
            >
              <span className="material-symbols-outlined text-[16px]">
                {rule.enabled === false ? "toggle_off" : "toggle_on"}
              </span>
              {rule.enabled === false ? "Enable" : "Disable"}
            </button>
            <button type="button" onClick={onEdit} title="Edit rule" className={actionBtnClass}>
              <span className="material-symbols-outlined text-[16px]">edit</span>
              Edit
            </button>
            <ConfirmButton label="Delete" icon="delete" onConfirm={onDelete} />
          </div>
        </div>
      </div>
    </Card>
  );
}

function RuleModal({ rule, templates, keys, keyName, onClose, onSave, saving }) {
  const isNew = !rule?.id;
  const [name, setName] = useState(rule?.name || "");
  const [sourceType, setSourceType] = useState(rule?.templateId ? "template" : "custom");
  const [templateId, setTemplateId] = useState(rule?.templateId || (templates[0]?.id || ""));
  const [mode, setMode] = useState(rule?.mode || "single");
  const [content, setContent] = useState(rule?.content || "");
  const [turns, setTurns] = useState(
    rule?.turns?.length
      ? rule.turns
      : [
          { role: "user", content: "" },
          { role: "assistant", content: "" },
        ]
  );
  const [position, setPosition] = useState(rule?.position || "prepend");
  const [enabled, setEnabled] = useState(rule?.enabled !== false);

  // Targets
  const [allModels, setAllModels] = useState(!rule?.models || rule.models.includes("*"));
  const [selectedModels, setSelectedModels] = useState(
    rule?.models ? rule.models.filter((m) => m !== "*") : []
  );
  const [pickerOpen, setPickerOpen] = useState(false);

  const [allKeys, setAllKeys] = useState(!rule?.apiKeys || rule.apiKeys.includes("*"));
  const [selectedKeys, setSelectedKeys] = useState(
    rule?.apiKeys ? rule.apiKeys.filter((k) => k !== "*") : []
  );
  const [keySelectVal, setKeySelectVal] = useState("");

  const activeTemplate = templates.find((t) => t.id === templateId) || null;

  const handleAddKey = (kId) => {
    if (!kId) return;
    if (!selectedKeys.includes(kId)) {
      setSelectedKeys([...selectedKeys, kId]);
    }
    setKeySelectVal("");
  };

  const handleRemoveKey = (kId) => {
    setSelectedKeys(selectedKeys.filter((k) => k !== kId));
  };

  const handleAddModel = (m) => {
    const val = modelPickValue(m);
    if (val && !selectedModels.includes(val)) {
      setSelectedModels([...selectedModels, val]);
    }
  };

  const handleRemoveModel = (m) => {
    setSelectedModels(selectedModels.filter((x) => x !== m));
  };

  const handleSave = () => {
    const trimmedName = name.trim() || "Untitled Rule";
    // "All models" is its own checkbox. An explicitly emptied tag list now means
    // "applies to nothing" — collapsing it to ["*"] turned a rule the user just
    // cleared into a global all-models rule.
    const models = allModels ? ["*"] : selectedModels;
    const apiKeys = allKeys ? ["*"] : selectedKeys;

    if (sourceType === "template") {
      if (!templateId) {
        alert("Please select a template");
        return;
      }
      onSave({
        id: rule?.id,
        name: trimmedName,
        templateId,
        position,
        enabled,
        models,
        apiKeys,
      });
    } else {
      if (mode === "single" && !content.trim()) {
        alert("Please provide prompt content");
        return;
      }
      if (mode === "chat" && !turns.some((t) => t.content.trim())) {
        alert("Please provide at least one conversation turn");
        return;
      }
      onSave({
        id: rule?.id,
        name: trimmedName,
        templateId: null,
        mode,
        content: mode === "single" ? content : "",
        turns: mode === "chat" ? turns.filter((t) => t.content.trim()) : [],
        position,
        enabled,
        models,
        apiKeys,
      });
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={isNew ? "New Prompt Rule" : "Edit Prompt Rule"}
      size="lg"
      bodyClassName="p-4 sm:p-6"
    >
      <div className="flex flex-col gap-4">
        <Input
          label="Rule name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Universal Coding Assistant"
        />

        {/* Source Type Selector */}
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-semibold text-text-muted">Prompt Source</label>
          <div className="flex overflow-hidden rounded-lg border border-border text-sm">
            <button
              type="button"
              onClick={() => setSourceType("template")}
              className={`flex-1 px-3 py-1.5 font-medium transition-colors ${
                sourceType === "template"
                  ? "bg-primary text-white"
                  : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Live Template Reference
            </button>
            <button
              type="button"
              onClick={() => setSourceType("custom")}
              className={`flex-1 px-3 py-1.5 font-medium transition-colors ${
                sourceType === "custom"
                  ? "bg-primary text-white"
                  : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Custom Prompt
            </button>
          </div>
        </div>

        {sourceType === "template" ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-2 p-3">
            {templates.length === 0 ? (
              <p className="text-xs text-amber-500">
                No templates exist yet. Create a template in the Templates section first, or choose Custom Prompt.
              </p>
            ) : (
              <>
                <label className="text-xs font-semibold text-text-muted">Select Template</label>
                <select
                  value={templateId}
                  onChange={(e) => setTemplateId(e.target.value)}
                  className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm text-text-main focus:border-primary focus:outline-none"
                >
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.mode === "chat" ? `${t.turns?.length || 0} turns` : "Single prompt"})
                    </option>
                  ))}
                </select>
                {activeTemplate && (
                  <div className="mt-1 flex flex-col gap-1 text-xs text-text-muted">
                    <span className="font-medium text-text-main">
                      Preview: {activeTemplate.mode === "chat" ? "Scripted chat" : "Single system prompt"}
                    </span>
                    <p className="line-clamp-3 rounded border border-border/50 bg-surface/50 p-2 font-mono text-[11px]">
                      {entryText(activeTemplate)}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex overflow-hidden rounded-lg border border-border text-sm">
                <button
                  type="button"
                  onClick={() => setMode("single")}
                  className={`px-3 py-1.5 font-medium transition-colors ${
                    mode === "single" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
                  }`}
                >
                  Single prompt
                </button>
                <button
                  type="button"
                  onClick={() => setMode("chat")}
                  className={`px-3 py-1.5 font-medium transition-colors ${
                    mode === "chat" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
                  }`}
                >
                  Chat script
                </button>
              </div>
              <span className="ml-auto text-xs text-text-muted">
                ~{estimateTokens(mode === "chat" ? (turns || []).map((t) => t.content).join("\n") : content)} tokens
              </span>
            </div>

            {mode === "single" ? (
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={6}
                placeholder="Write the system prompt…"
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[13px] leading-relaxed focus:border-primary focus:outline-none"
              />
            ) : (
              <div className="flex flex-col gap-2">
                {(turns || []).map((t, i) => (
                  <div key={i} className="flex items-start gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setTurns((ts) =>
                          ts.map((item, j) => (j === i ? { ...item, role: item.role === "user" ? "assistant" : "user" } : item))
                        )
                      }
                      className={`mt-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-transform active:scale-90 ${
                        t.role === "user" ? "bg-surface-3 text-text-muted" : "bg-primary/15 text-primary"
                      }`}
                      title="Click to toggle user/assistant"
                    >
                      <span className="material-symbols-outlined text-[16px]">
                        {t.role === "user" ? "person" : "smart_toy"}
                      </span>
                    </button>
                    <textarea
                      value={t.content}
                      onChange={(e) => {
                        const val = e.target.value;
                        setTurns((ts) => ts.map((item, j) => (j === i ? { ...item, content: val } : item)));
                      }}
                      rows={2}
                      placeholder={t.role === "user" ? "User message…" : "Assistant reply…"}
                      className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm leading-relaxed focus:border-primary focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setTurns((ts) => ts.filter((_, j) => j !== i))}
                      title="Remove turn"
                      className="mt-2 shrink-0 text-text-muted transition-colors hover:text-red-500"
                    >
                      <span className="material-symbols-outlined text-[18px]">close</span>
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setTurns((ts) => [
                      ...(ts || []),
                      { role: ts?.length && ts[ts.length - 1].role === "user" ? "assistant" : "user", content: "" },
                    ])
                  }
                  className="flex items-center gap-1 self-start text-xs font-semibold text-primary transition-colors hover:underline"
                >
                  <span className="material-symbols-outlined text-[16px]">add</span>
                  Add turn
                </button>
              </div>
            )}
          </div>
        )}

        {/* Position Toggle */}
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-semibold text-text-muted">Position in System Prompt</label>
          <div className="flex overflow-hidden rounded-lg border border-border text-sm">
            <button
              type="button"
              onClick={() => setPosition("prepend")}
              className={`flex-1 px-3 py-1.5 font-medium transition-colors ${
                position === "prepend" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Prepend (Top of System)
            </button>
            <button
              type="button"
              onClick={() => setPosition("append")}
              className={`flex-1 px-3 py-1.5 font-medium transition-colors ${
                position === "append" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Append (Bottom of System)
            </button>
          </div>
        </div>

        {/* Target Models */}
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-2 p-3">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-text-main">Target Models</label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={allModels}
                onChange={(e) => setAllModels(e.target.checked)}
                className="rounded border-border"
              />
              All models (*)
            </label>
          </div>
          {!allModels && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-1.5">
                {selectedModels.length === 0 ? (
                  <span className="text-xs text-text-muted">No models selected (will apply to none).</span>
                ) : (
                  selectedModels.map((m) => (
                    <span
                      key={m}
                      className="inline-flex items-center gap-1 rounded bg-surface px-2 py-1 text-xs font-mono text-text-main border border-border"
                    >
                      {m}
                      <button
                        type="button"
                        onClick={() => handleRemoveModel(m)}
                        className="text-text-muted hover:text-red-500"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
              <Button
                size="sm"
                variant="outline"
                icon="add"
                onClick={() => setPickerOpen(true)}
                className="self-start text-xs"
              >
                Add model
              </Button>
            </div>
          )}
        </div>

        {/* Target API Keys */}
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-2 p-3">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-text-main">Target API Keys</label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={allKeys}
                onChange={(e) => setAllKeys(e.target.checked)}
                className="rounded border-border"
              />
              All API keys (*)
            </label>
          </div>
          {!allKeys && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-1.5">
                {selectedKeys.length === 0 ? (
                  <span className="text-xs text-text-muted">No keys selected (will apply to none).</span>
                ) : (
                  selectedKeys.map((k) => (
                    <span
                      key={k}
                      className="inline-flex items-center gap-1 rounded bg-surface px-2 py-1 text-xs text-text-main border border-border"
                    >
                      {keyName(k)}
                      <button
                        type="button"
                        onClick={() => handleRemoveKey(k)}
                        className="text-text-muted hover:text-red-500"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={keySelectVal}
                  onChange={(e) => {
                    handleAddKey(e.target.value);
                  }}
                  className="rounded-md border border-border bg-surface px-2.5 py-1 text-xs text-text-main focus:border-primary focus:outline-none"
                >
                  <option value="">+ Add an API key...</option>
                  {keys
                    .filter((k) => !selectedKeys.includes(k.id))
                    .map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name || k.id}
                      </option>
                    ))}
                </select>
              </div>
            </div>
          )}
        </div>

        {/* Enabled Checkbox */}
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-text-main">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="rounded border-border"
          />
          Enable this rule
        </label>

        {/* Modal Actions */}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving}>
            {saving ? "Saving…" : "Save Rule"}
          </Button>
        </div>
      </div>

      {/* A rule targets many models, so the picker stays open across picks:
          clicking an already-added model removes it. The backend already
          stores models as an array (cleanRule) and matches any of them. */}
      <ModelSelectModal
        isOpen={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={handleAddModel}
        onDeselect={(m) => handleRemoveModel(modelPickValue(m))}
        onSelectBatch={(list) => {
          const vals = list.map(modelPickValue).filter(Boolean);
          setSelectedModels((prev) => Array.from(new Set([...prev, ...vals])));
        }}
        onDeselectBatch={(list) => {
          const drop = new Set(list.map(modelPickValue));
          setSelectedModels((prev) => prev.filter((m) => !drop.has(m)));
        }}
        addedModelValues={selectedModels}
        closeOnSelect={false}
        title="Add target models"
        hideCombos
        hideInjections
      />
    </Modal>
  );
}
// ------------------------------------------------------------ injections
// One coordinate = one injection. A coordinate is a scope (global, or a
// model name) optionally narrowed to one API key.

function coordId(c) {
  if (c.scope === "global") return c.keyId ? `key:${c.keyId}` : "global";
  if (c.scope === "variant") return `variant:${c.name || ""}`;
  if (c.scope === "combo") return `combo:${c.model || ""}`;
  return c.keyId ? `km:${c.keyId}::${c.model}` : `model:${c.model}`;
}

// The shared create/edit form: target coordinate on top, the prompt
// editor below. In create mode the prompt can start from a template.
function InjectionForm({
  initialCoord,
  entryAt,
  keys,
  keyName,
  templates,
  modelOptions,
  combos = [],
  variantNames = [],
  namePicker = true,
  allowTemplateSource,
  saving,
  onSave,
  onClear,
  onCancel,
  // Edit mode (card-inline form): the form edits ONE existing entry.
  // Its content stays bound to that source entry while the target
  // coordinate remains editable as the move destination — changing the
  // name or backing model must move the entry, never wipe it.
  lockSource = false,
}) {
  const [scope, setScope] = useState(initialCoord.scope);
  const [model, setModel] = useState(initialCoord.model || "");
  const [keyId, setKeyId] = useState(initialCoord.keyId || "");
  const [source, setSource] = useState("new"); // new | template
  const [templateId, setTemplateId] = useState("");
  const [customized, setCustomized] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const template = templates.find((t) => t.id === templateId) || null;
  const fromTemplate = allowTemplateSource && source === "template" && template;

  // One prompt, one custom-named model: a variant is a name (no "/")
  // backed by exactly one routed "provider/model". Picking the variant
  // serves that model WITH the prompt; picking the raw model serves it
  // WITHOUT any prompt. A combo target sets that combo's own prompt
  // (pro.27) — it applies to every member of the combo.
  const mainName = model.trim();

  // In edit mode the form is bound to the entry it opened with, captured
  // once at mount. Changing the target only changes the move destination;
  // it must never swap the editor content underneath the user.
  const [sourceEntry] = useState(() =>
    lockSource && entryAt ? entryAt(initialCoord) : null
  );
  const sourceScope = lockSource ? initialCoord.scope : null;
  const boundToSource = lockSource && scope === sourceScope;
  // Applying a template in edit mode must not silently re-enable a
  // disabled entry: keep the entry being edited's enabled state.
  // In create mode a new entry is enabled (template has no say).
  const templateEnabled = lockSource ? sourceEntry?.enabled !== false : true;

  // The variant's custom name: it IS the coordinate (not a display field).
  // In edit mode it starts at the source variant's name; changing it
  // renames the variant (a move). In add mode typing an existing
  // variant's name loads that variant for editing.
  const [name, setName] = useState(() =>
    lockSource ? initialCoord.name || "" : ""
  );

  // Auto variant name (create mode only): picking a model suggests
  // "<slug>-JB", "-JB2" … when taken. Typing the name by hand stops the
  // auto-fill; clearing it re-arms it. Programmatic setName never fires
  // onChange, so an auto-filled name stays auto-fillable.
  const [nameTouched, setNameTouched] = useState(false);
  useEffect(() => {
    if (scope !== "variant" || lockSource || nameTouched) return;
    const suggestion = suggestVariantName(model, variantNames);
    if (suggestion && suggestion !== name) setName(suggestion);
  }, [model, scope, nameTouched, lockSource, variantNames, name]);

  // R7 locked sampling params for variants (prompt text untouched).
  const [samplingState, setSamplingState] = useState({ temperature: "", top_p: "", max_tokens: "" });

  const submitEntry = (fields) => {
    // R7 locked sampling params (variant only): merged into the variant
    // record, never into prompt text. Blank = client default.
    const withSampling = (f) => {
      if (scope !== "variant") return f;
      const sampling = {};
      const t = parseFloat(samplingState.temperature);
      const p = parseFloat(samplingState.top_p);
      const m = parseInt(samplingState.max_tokens, 10);
      if (Number.isFinite(t)) sampling.temperature = t;
      if (Number.isFinite(p)) sampling.top_p = p;
      if (Number.isFinite(m)) sampling.max_tokens = m;
      return { ...f, sampling: Object.keys(sampling).length ? sampling : null };
    };
    if (scope === "variant") {
      onSave(
        { scope, name: name.trim(), model: mainName },
        fromTemplate ? { ...withSampling(fields), templateName: template.name } : withSampling(fields)
      );
      return;
    }
    if (scope === "combo") {
      onSave(
        { scope, model: mainName },
        fromTemplate ? { ...fields, templateName: template.name } : fields
      );
      return;
    }
    onSave(
      { scope, model: mainName, keyId },
      fromTemplate ? { ...fields, templateName: template.name } : fields
    );
  };
  // Add mode: the editor shows the entry that already lives at the chosen
  // coordinate — picking a target is also how you edit it. Edit mode: the
  // editor stays on the source entry; only the destination moves.
  // Combo targets live on the combo itself (pro.27), not in the injection
  // store, so a combo pick loads that combo's stored prompt instead.
  const comboEntry =
    scope === "combo"
      ? (combos.find((c) => c.name === model.trim())?.prompt || null)
      : null;
  const currentEntry =
    scope === "combo"
      ? comboEntry
      : entryAt
        ? entryAt(
            scope === "variant"
              ? { scope, name: name.trim(), model: model.trim() }
              : { scope, model: model.trim(), keyId }
          )
        : null;
  const baseEntry = boundToSource ? sourceEntry : currentEntry;
  // Load the variant's saved sampling params when the variant target changes.
  useEffect(() => {
    if (scope === "variant") {
      const s = baseEntry?.sampling || {};
      setSamplingState({
        temperature: s.temperature ?? "",
        top_p: s.top_p ?? "",
        max_tokens: s.max_tokens ?? "",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, name]);
  const editorInitial = fromTemplate
    ? { ...template, enabled: templateEnabled }
    : baseEntry;
  const editorKey = fromTemplate
    ? `tpl-${template.id}`
    : boundToSource
      ? `src-${coordId(initialCoord)}`
      : `coord-${coordId(
          scope === "variant"
            ? { scope, name: name.trim(), model: model.trim() }
            : scope === "combo"
              ? { scope, model: model.trim() }
              : { scope, model: model.trim(), keyId }
        )}-${currentEntry?.updatedAt || "new"}`;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-muted">Target</span>
          <div className="flex overflow-hidden rounded-lg border border-border text-sm">
            <button
              type="button"
              onClick={() => setScope("variant")}
              className={`px-3 py-2 font-medium transition-colors ${
                scope === "variant" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Variant
            </button>
            <button
              type="button"
              onClick={() => setScope("global")}
              className={`px-3 py-2 font-medium transition-colors ${
                scope === "global" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              Global
            </button>
            <button
              type="button"
              onClick={() => setScope("combo")}
              className={`rounded-full px-3 py-2 font-medium transition-colors ${
                scope === "combo" ? "bg-primary text-white" : "text-text-muted hover:text-text-main"
              }`}
            >
              Combo
            </button>
          </div>
        </div>
        {(scope === "variant" || scope === "model" || scope === "combo") && (
          <div className="order-3 flex min-w-0 basis-full gap-2 sm:order-2 sm:basis-auto sm:flex-1">
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={scope === "variant" ? translate("provider/model — backing model, e.g. dahl/deepseek-ai/DeepSeek-V4-Flash-0731") : scope === "combo" ? translate("combo name, e.g. uncensoreds_models") : translate("provider/model")}
              list="pi-model-names"
              className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[13px]"
            />
            {namePicker && (
              <button type="button" onClick={() => setPickerOpen(true)} className={SELECT_BTN_CLASS}>
                Select
              </button>
            )}
          </div>
        )}
        {scope !== "variant" && (
        <label className="order-2 flex min-w-[180px] flex-1 flex-col gap-1 sm:order-3 sm:max-w-[240px]">
          <span className="text-xs font-medium text-text-muted">API key (optional)</span>
          <select
            value={keyId}
            onChange={(e) => setKeyId(e.target.value)}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm"
          >
            <option value="">All keys</option>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>{keyName(k.id)}</option>
            ))}
          </select>
        </label>
        )}
      </div>

      {scope === "variant" && model.trim() && !model.includes("/") && (
        <p className="-mt-1 text-[11px] leading-snug text-text-muted">
          {combos.some((c) => c.name === model.trim())
            ? `Backing is combo "${model.trim()}" — its members share this prompt, with fallback and rotation.`
            : "Backing must be a provider/model (e.g. dahl/…) or an existing combo name."}
        </p>
      )}

      {scope === "variant" && name.trim().includes("/") && (
        <p className="-mt-1 text-[11px] leading-snug text-text-muted">
          Variant name must not contain "/" — it is a custom name, not a provider/model.
        </p>
      )}

      {scope === "combo" && (
        <p className="-mt-1 text-[11px] leading-snug text-text-muted">
          Sets the combo's prompt for all its members.
        </p>
      )}

      {scope === "variant" && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-muted">Variant name (required)</span>
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(e.target.value.trim() !== "");
            }}
            placeholder={translate("e.g. dahlunce — this model's custom name")}
            className="rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[13px]"
          />
        </label>
      )}

      {scope === "variant" && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-muted">Locked sampling (variant only — blank = client default)</span>
          <div className="flex flex-wrap gap-2">
            <label className="flex flex-1 min-w-[120px] flex-col gap-1">
              <span className="text-[11px] text-text-muted">temperature (0–2)</span>
              <input type="number" step="0.1" min="0" max="2" value={samplingState.temperature} onChange={(e) => setSamplingState((s) => ({ ...s, temperature: e.target.value }))} placeholder="client default" className="rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
            </label>
            <label className="flex flex-1 min-w-[120px] flex-col gap-1">
              <span className="text-[11px] text-text-muted">top_p (0–1)</span>
              <input type="number" step="0.05" min="0" max="1" value={samplingState.top_p} onChange={(e) => setSamplingState((s) => ({ ...s, top_p: e.target.value }))} placeholder="client default" className="rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
            </label>
            <label className="flex flex-1 min-w-[120px] flex-col gap-1">
              <span className="text-[11px] text-text-muted">max_tokens</span>
              <input type="number" min="1" value={samplingState.max_tokens} onChange={(e) => setSamplingState((s) => ({ ...s, max_tokens: e.target.value }))} placeholder="client default" className="rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
            </label>
          </div>
        </div>
      )}

      {allowTemplateSource && templates.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border border-border text-sm">
            <button
              type="button"
              onClick={() => setSource("new")}
              className={`px-3 py-1.5 font-medium transition-colors ${
                source === "new" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              New prompt
            </button>
            <button
              type="button"
              onClick={() => setSource("template")}
              className={`px-3 py-1.5 font-medium transition-colors ${
                source === "template" ? "bg-primary text-white" : "bg-surface text-text-muted hover:text-text-main"
              }`}
            >
              From template
            </button>
          </div>
          {source === "template" && (
            <select
              value={templateId}
              onChange={(e) => {
                setTemplateId(e.target.value);
                setCustomized(false);
              }}
              className="w-full min-w-0 rounded-lg border border-border bg-surface px-3 py-2 text-sm sm:w-auto sm:flex-1 sm:max-w-[280px]"
            >
              <option value="">— choose a template —</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
        </div>
      )}

      {allowTemplateSource && source === "template" && !template ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-sm text-text-muted">
          Choose a template above — its prompt is used exactly as saved.
        </p>
      ) : fromTemplate && !customized ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border border-border bg-surface-2 px-3 py-2.5">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <EntryBadge entry={template} />
              <span className="text-xs text-text-muted">
                ~{estimateTokens(entryText(template))} tokens
                {template.mode !== "chat" ? ` · ${template.position}` : ""}
              </span>
            </div>
            {template.mode === "chat" ? (
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {(template.turns || []).map((t, i) => (
                  <p key={i} className="line-clamp-2 text-[13px] leading-relaxed text-text-muted">
                    <span className="font-semibold text-text-main">{t.role === "user" ? "You" : "Bot"}:</span>{" "}
                    {t.content}
                  </p>
                ))}
              </div>
            ) : (
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-text-muted">
                {template.content}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-muted">Used exactly as saved in the template.</span>
            <div className="ml-auto flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setCustomized(true)}>
                Customize
              </Button>
              <Button
                size="sm"
                disabled={saving}
                onClick={() =>
                  submitEntry(
                    template.mode === "chat"
                      ? { mode: "chat", turns: template.turns, position: template.position, enabled: templateEnabled }
                      : { mode: "single", content: template.content, position: template.position, enabled: templateEnabled }
                  )
                }
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          {fromTemplate && (
            <p className="text-xs text-text-muted">
              Your customized copy — the template itself stays unchanged.
            </p>
          )}
          <InjectEditor
            key={editorKey}
            initial={editorInitial}
            saving={saving}
            onSave={submitEntry}
            onClear={onClear}
            onCancel={onCancel}
            clearLabel="Delete"
          />
        </>
      )}
      <ModelSelectModal
        isOpen={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(m) => {
          setModel(modelPickValue(m));
          setPickerOpen(false);
        }}
        title={translate("Select model")}
        hideCombos={scope !== "combo" && scope !== "variant"}
        hideInjections
      />
    </div>
  );
}

// ------------------------------------------------------------ page

export default function PromptInjectionClient() {
  const [msg, setMsg] = useState(null);
  const toastTimer = useRef(null);
  const showToast = useCallback((text, type = "success") => {
    setMsg({ text, type });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setMsg(null), 2600);
  }, []);
  const [loading, setLoading] = useState(true);
  const [global_, setGlobal] = useState(null);
  const [userPrompts, setUserPrompts] = useState({});
  const [variants, setVariants] = useState({});
  const [keyModelPrompts, setKeyModelPrompts] = useState({});
  const [templates, setTemplates] = useState([]);
  const [keys, setKeys] = useState([]);
  const [modelOptions, setModelOptions] = useState([]);
  const [combos, setCombos] = useState([]);
  const [nodePrefixes, setNodePrefixes] = useState({});
  const [saving, setSaving] = useState("");
  const [editingTemplate, setEditingTemplate] = useState(undefined); // undefined=closed, null=new
  const [editingCoordId, setEditingCoordId] = useState(null);
  const [createSaving, setCreateSaving] = useState(false);
  const [createFormKey, setCreateFormKey] = useState(0);
  const [rules, setRules] = useState([]);
  const [editingRule, setEditingRule] = useState(undefined); // undefined=closed, null=new, object=edit
  const [ruleSaving, setRuleSaving] = useState(false);
  const [injectStats, setInjectStats] = useState(null);
  const [importPreview, setImportPreview] = useState(null);
  const load = useCallback(async () => {
    try {
      const [injRes, keyRes, modelsRes, nodesRes, combosRes] = await Promise.all([
        fetch(API),
        fetch("/api/keys"),
        fetch("/api/models"),
        fetch("/api/provider-nodes"),
        fetch("/api/combos"),
      ]);
      fetch("/api/prompt-injection/stats?days=14")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => setInjectStats(d && typeof d === "object" ? d : null))
        .catch(() => {});
      const inj = await injRes.json();
      setGlobal(inj.global || null);
      setUserPrompts(inj.userPrompts || {});
      setVariants(inj.variants || {});
      setKeyModelPrompts(inj.keyModelPrompts || {});
      setTemplates(Array.isArray(inj.templates) ? inj.templates : []);
      setRules(Array.isArray(inj.rules) ? inj.rules : []);
      const keyData = await keyRes.json();
      const list = Array.isArray(keyData?.keys) ? keyData.keys : Array.isArray(keyData) ? keyData : [];
      setKeys(list);
      // Suggestion list for injection targets: routed provider models
      // only. Bare ids never match, so they do not belong in the picker.
      // (Combo targets are picked from the modal's Combos section, not
      // from this list — see the Combo scope in InjectionForm.)
      const names = new Set();
      try {
        const modelsData = await modelsRes.json();
        for (const m of modelsData?.models || []) {
          if (m.routedModel) names.add(m.routedModel);
          if (m.fullModel) names.add(m.fullModel);
        }
      } catch { /* models list is a convenience, not a requirement */ }
      setModelOptions([...names].sort());
      // Friendly prefixes for variant backings (display only).
      try {
        const nodesData = await nodesRes.json();
        setNodePrefixes(nodePrefixById(nodesData?.nodes || []));
      } catch { /* labels are a convenience, not a requirement */ }
      // Combo list for the Combo target: name + stored prompt, so picking
      // a combo loads its prompt for editing (2026-11-18, user suggestion).
      try {
        const combosData = await combosRes.json();
        setCombos(Array.isArray(combosData?.combos) ? combosData.combos : []);
      } catch { setCombos([]); }
    } catch {
      showToast("Failed to load prompt injections", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => { load(); }, [load]);

  const put = async (payload, tag, okMsg) => {
    setSaving(tag);
    try {
      const res = await fetch(API, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("save failed");
      showToast(okMsg, "success");
      await load();
      return true;
    } catch {
      showToast("Failed to save", "error");
      return false;
    } finally {
      setSaving("");
    }
  };

  const del = async (qs, tag, okMsg) => {
    setSaving(tag);
    try {
      const res = await fetch(`${API}?${qs}`, { method: "DELETE" });
      if (!res.ok) throw new Error("delete failed");
      showToast(okMsg, "success");
      await load();
    } catch {
      showToast("Failed to delete", "error");
    } finally {
      setSaving("");
    }
  };

  const keyName = useCallback(
    (id) => keys.find((k) => k.id === id)?.name || id,
    [keys]
  );

  // ---- coordinates ----
  const entryAt = useCallback(
    (coord) => {
      if (!coord) return null;
      if (coord.scope === "global") {
        return coord.keyId ? userPrompts[coord.keyId] || null : global_;
      }
      if (coord.scope === "variant") {
        if (!coord.name) return null;
        return variants[coord.name] || null;
      }
      if (!coord.model) return null;
      return coord.keyId
        ? keyModelPrompts[coord.keyId]?.[coord.model] || null
        : null;
    },
    [global_, userPrompts, variants, keyModelPrompts]
  );

  const putCoord = (coord, fields) => {
    if (coord.scope === "global") {
      if (coord.keyId) return { payload: { keyId: coord.keyId, ...fields } };
      return { payload: { global: fields } };
    }
    if (coord.scope === "variant") {
      return { payload: { variant: { name: coord.name, model: coord.model, ...fields } } };
    }
    if (coord.keyId) return { payload: { keyId: coord.keyId, model: coord.model, ...fields } };
    return { payload: { model: coord.model, ...fields } };
  };

  const deleteCoord = async (coord) => {
    if (coord.scope === "global" && !coord.keyId) {
      await put({ global: {} }, "global", "Injection deleted");
      return;
    }
    if (coord.scope === "global") {
      await del(`keyId=${encodeURIComponent(coord.keyId)}`, coordId(coord), "Injection deleted");
      return;
    }
    if (coord.scope === "variant") {
      await del(`variant=${encodeURIComponent(coord.name)}`, coordId(coord), "Injection deleted");
      return;
    }
    if (coord.keyId) {
      await del(
        `keyId=${encodeURIComponent(coord.keyId)}&model=${encodeURIComponent(coord.model)}`,
        coordId(coord),
        "Injection deleted"
      );
      return;
    }
    await del(`model=${encodeURIComponent(coord.model)}`, coordId(coord), "Injection deleted");
  };

  // Save an injection at a coordinate. When editing and the coordinate
  // changed, the entry moves: write the new coordinate, delete the old —
  // and refuse to land on a coordinate that already has an injection.
  const saveInjection = async (fromCoord, toCoord, fields) => {
    // Combo target (2026-11-18, user suggestion): a combo's prompt lives
    // on the combo itself (pro.27), not in the injection store — so a
    // combo pick writes to the combos API, not /api/prompt-injection.
    if (toCoord.scope === "combo") {
      const name = (toCoord.model || "").trim();
      const combo = combos.find((c) => c.name === name);
      if (!name || !combo) {
        showToast("Pick a combo first", "error");
        return false;
      }
      setSaving(`combo:${name}`);
      try {
        const res = await fetch(`/api/combos/${combo.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: fields }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showToast(err.error || "Failed to save combo prompt", "error");
          return false;
        }
        // Moving an injection entry onto a combo: drop the old entry.
        if (fromCoord && coordId(fromCoord) !== `combo:${name}`) {
          await deleteCoord(fromCoord).catch(() => {});
        }
        showToast("Combo prompt saved", "success");
        if (fromCoord) setEditingCoordId(null);
        await load();
        return true;
      } catch {
        showToast("Failed to save combo prompt", "error");
        return false;
      } finally {
        setSaving("");
      }
    }
    if (toCoord.scope === "variant") {
      if (!toCoord.name || toCoord.name.includes("/")) {
        showToast("Variant name is required and must not contain \"/\"", "error");
        return false;
      }
      // PATCH-ABCE (C): backing may be a provider/model or an existing
      // combo name (the server re-checks the combo exists).
      if (!toCoord.model || (!toCoord.model.includes("/") && !combos.some((c) => c.name === toCoord.model.trim()))) {
        showToast("Backing model is required — pick a provider/model or an existing combo", "error");
        return false;
      }
    }
    if (toCoord.scope === "model" && !toCoord.model) {
      showToast("Model name is required", "error");
      return false;
    }
    const fromId = fromCoord ? coordId(fromCoord) : null;
    const toId = coordId(toCoord);
    const moving = fromCoord && fromId !== toId;
    if (moving && entryAt(toCoord)) {
      showToast("That target already has an injection — edit it instead", "error");
      return false;
    }
    if (!moving) {
      const { payload } = putCoord(toCoord, fields);
      const ok = await put(payload, toId, "Injection saved");
      if (ok && fromCoord) setEditingCoordId(null);
      return ok;
    }
    setSaving(fromId);
    try {
      const { payload } = putCoord(toCoord, fields);
      const r1 = await fetch(API, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!r1.ok) throw new Error("move failed");
      // Delete the old coordinate directly (no toast of its own).
      if (fromCoord.scope === "global" && !fromCoord.keyId) {
        await fetch(API, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ global: {} }),
        });
      } else {
        const qs =
          fromCoord.scope === "global"
            ? `keyId=${encodeURIComponent(fromCoord.keyId)}`
            : fromCoord.scope === "variant"
              ? `variant=${encodeURIComponent(fromCoord.name)}`
              : fromCoord.keyId
                ? `keyId=${encodeURIComponent(fromCoord.keyId)}&model=${encodeURIComponent(fromCoord.model)}`
                : `model=${encodeURIComponent(fromCoord.model)}`;
        await fetch(`${API}?${qs}`, { method: "DELETE" });
      }
      showToast("Injection saved", "success");
      setEditingCoordId(null);
      await load();
      return true;
    } catch {
      showToast("Failed to save", "error");
      return false;
    } finally {
      setSaving("");
    }
  };


  // Unified rows in stack order: global → key → variant → model+key.
  const rows = [];
  if (global_) rows.push({ coord: { scope: "global" }, entry: global_ });
  for (const keyId of Object.keys(userPrompts).sort((a, b) => keyName(a).localeCompare(keyName(b)))) {
    rows.push({ coord: { scope: "global", keyId }, entry: userPrompts[keyId] });
  }
  for (const name of Object.keys(variants).sort()) {
    rows.push({ coord: { scope: "variant", name, model: variants[name].model }, entry: variants[name] });
  }
  for (const keyId of Object.keys(keyModelPrompts).sort((a, b) => keyName(a).localeCompare(keyName(b)))) {
    for (const model of Object.keys(keyModelPrompts[keyId]).sort()) {
      rows.push({ coord: { scope: "model", model, keyId }, entry: keyModelPrompts[keyId][model] });
    }
  }

  const statsByName = injectStats?.totals?.byName || {};
  const usagesByName = {};
  for (const { coord, entry } of rows) {
    const tn = entry?.templateName;
    if (tn) (usagesByName[tn] ||= []).push({ coord, entry });
  }

  const saveTemplate = async (payload) => {
    if (!payload.name) {
      showToast("Template name is required", "error");
      return;
    }
    const ok = await put({ template: payload }, "template", "Template saved");
    if (ok) setEditingTemplate(undefined);
  };

  // Copy feedback follows the base app: the button itself flips to a
  // check + "Copied" for 2s (useCopyToClipboard), right where you tapped.
  const { copied, copy: copyWithFeedback } = useCopyToClipboard(2000);
  const copyName = (name) => copyWithFeedback(name, `name:${name}`);
  const copyPrompt = (entry, id) => copyWithFeedback(entryText(entry), id);

  // ---- Import / Export ----
  const exportInjections = async () => {
    try {
      const res = await fetch(API);
      const data = await res.json();
      const blob = new Blob(
        [JSON.stringify({ app: "9router-pro", kind: "prompt-injections", version: 2, ...data }, null, 2)],
        { type: "application/json" }
      );
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "prompt-injections.json";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch {
      showToast("Export failed", "error");
    }
  };

  const importInjections = async (file) => {
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      showToast("Import failed — not a valid injections file", "error");
      return;
    }
    const items = planImport(data);
    if (!items.length) {
      await applyImport(data);
      return;
    }
    setImportPreview({ data, items });
  };

  // Preview planner: mirrors the apply loop + route validation using only
  // data this page already fetched. Names + coordinates + counts ONLY —
  // prompt text (old or new) is never put in a preview row. Server
  // validation stays authoritative: the final toast counts come from it.
  // opt46 (I1): content predicates shared by planImport (preview) and
  // applyImport (execution) — an entry with no content/turns is EMPTY, and
  // the server treats an empty save as DELETE. The import path must never
  // send such entries, or a preview that says "overwrite" would silently
  // delete live injections.
  const validEntry = (e) => {
    if (!e || typeof e !== "object") return false;
    if (e.mode === "chat") return Array.isArray(e.turns) && e.turns.length > 0;
    return typeof e.content === "string" && e.content.trim().length > 0;
  };
  const validVariant = (name, model) => {
    const n = typeof name === "string" ? name.trim() : "";
    // PATCH-ABCE (C): backing may be a provider/model or an existing
    // combo name.
    return !!n && n.length <= 80 && !n.includes("/") && n !== "global" && n !== "user" &&
      typeof model === "string" && model.trim() &&
      (model.includes("/") || combos.some((c) => c.name === model.trim()));
  };
  const slugVariant = (model) => {
    const slash = model.indexOf("/");
    const provider = slash > 0 ? model.slice(0, slash) : "custom";
    const providerPart = provider.startsWith("openai-compatible-chat-") ? "custom" : provider;
    const last = model.slice(model.lastIndexOf("/") + 1);
    const slugged = last.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "model";
    return `${providerPart}-${slugged}`.slice(0, 80);
  };
  const planImport = (data) => {
    const items = [];
    const knownKey = (id) => keys.some((k) => k.id === id);
    if (data.global) {
      items.push(validEntry(data.global)
        ? { coord: "Global", name: "Global", action: global_ ? "overwrite" : "new" }
        : { coord: "Global", name: "Global", action: "skip", reason: "Invalid entry" });
    }
    // Legacy files call templates "presets" — both are accepted.
    for (const template of data.templates || data.presets || []) {
      const { targets, ...rest } = template || {};
      const name = typeof rest.name === "string" ? rest.name.trim() : "";
      if (!name || !validEntry(rest)) {
        items.push({ coord: "Template", name: name || "—", action: "skip", reason: "Invalid entry" });
        continue;
      }
      items.push({ coord: "Template", name, action: templates.some((t) => t.name === name) ? "overwrite" : "new" });
    }
    for (const [name, entry] of Object.entries(data.variants || {})) {
      if (!validVariant(name, entry?.model) || !validEntry(entry)) {
        items.push({ coord: "Variant", name: name || "—", action: "skip", reason: "Invalid entry" });
        continue;
      }
      items.push({ coord: "Variant", name, action: variants[name] ? "overwrite" : "new" });
    }
    // Legacy backups carry model-coordinate entries: they become
    // variants (name from the old label, else derived from the model).
    for (const [model, entry] of Object.entries(data.prompts || {})) {
      const { name: _n, label: _l, ...rest } = entry || {};
      const name = (_n || _l || "").trim() || slugVariant(model);
      if (!validVariant(name, model) || !validEntry(rest)) {
        items.push({ coord: "Variant", name: name || "—", action: "skip", reason: "Invalid entry" });
        continue;
      }
      items.push({ coord: "Variant", name, action: variants[name] ? "overwrite" : "new" });
    }
    for (const [keyId, entry] of Object.entries(data.userPrompts || {})) {
      if (!knownKey(keyId)) {
        items.push({ coord: "API key", name: keyName(keyId), action: "skip", reason: "Unknown API key" });
        continue;
      }
      if (!validEntry(entry)) {
        items.push({ coord: "API key", name: keyName(keyId), action: "skip", reason: "Invalid entry" });
        continue;
      }
      items.push({ coord: "API key", name: keyName(keyId), action: userPrompts[keyId] ? "overwrite" : "new" });
    }
    for (const [keyId, models] of Object.entries(data.keyModelPrompts || {})) {
      if (!knownKey(keyId)) {
        items.push({ coord: "API key", name: keyName(keyId), action: "skip", reason: "Unknown API key" });
        continue;
      }
      for (const [model, entry] of Object.entries(models || {})) {
        if (!validEntry(entry)) {
          items.push({
            coord: "Model + Key", name: `${keyName(keyId)} · ${model}`,
            action: "skip", reason: "Invalid entry",
          });
          continue;
        }
        items.push({
          coord: "Model + Key", name: `${keyName(keyId)} · ${model}`,
          action: keyModelPrompts[keyId]?.[model] ? "overwrite" : "new",
        });
      }
    }
    return items;
  };

  // Apply loop, unchanged from before the preview step: per-item PUTs
  // through the same route (merge per coordinate, server validation
  // authoritative), then the same toast + reload.
  const applyImport = async (data) => {
    try {
      let applied = 0;
      let skipped = 0;
      const send = async (payload) => {
        const res = await fetch(API, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) applied++; else skipped++;
      };
      if (data.global) await send({ global: data.global });
      // Legacy files call templates "presets" — both are accepted.
      for (const template of data.templates || data.presets || []) {
        const { targets, ...rest } = template || {};
        await send({ template: rest });
      }
      for (const [name, entry] of Object.entries(data.variants || {})) {
        await send({ variant: { name, ...entry } });
      }
      for (const [model, entry] of Object.entries(data.prompts || {})) {
        const { name: _n, label: _l, ...rest } = entry || {};
        const name = (_n || _l || "").trim() || slugVariant(model);
        await send({ variant: { name, model, ...rest } });
      }
      for (const [keyId, entry] of Object.entries(data.userPrompts || {})) {
        if (!keys.some((k) => k.id === keyId)) { skipped++; continue; }
        await send({ keyId, ...entry });
      }
      for (const [keyId, models] of Object.entries(data.keyModelPrompts || {})) {
        if (!keys.some((k) => k.id === keyId)) { skipped++; continue; }
        for (const [model, entry] of Object.entries(models || {})) {
          await send({ keyId, model, ...entry });
        }
      }
      if (Array.isArray(data.rules) && data.rules.length) {
        await send({ rules: data.rules });
      }
      showToast(`Imported ${applied} item(s)${skipped ? `, ${skipped} skipped` : ""}`, "success");
      await load();
    } catch {
      showToast("Import failed — not a valid injections file", "error");
    }
  };

  // ---- Rule actions ----
  const saveRule = async (ruleData) => {
    setRuleSaving(true);
    try {
      const ok = await put({ rule: ruleData }, "rule", "Prompt rule saved");
      if (ok) setEditingRule(undefined);
    } finally {
      setRuleSaving(false);
    }
  };

  const deleteRule = async (ruleId) => {
    await del(`ruleId=${encodeURIComponent(ruleId)}`, `rule-${ruleId}`, "Prompt rule deleted");
  };

  const moveRule = async (index, dir) => {
    const targetIdx = index + dir;
    if (targetIdx < 0 || targetIdx >= rules.length) return;
    const next = [...rules];
    const temp = next[index];
    next[index] = next[targetIdx];
    next[targetIdx] = temp;
    setRules(next);
    await put({ rules: next }, "reorder-rules", "Rules reordered");
  };

  const toggleRuleEnabled = async (rule) => {
    const updated = { ...rule, enabled: rule.enabled === false ? true : false };
    await put({ rule: updated }, `toggle-${rule.id}`, rule.enabled === false ? "Rule enabled" : "Rule disabled");
  };
  // ---- Stack Preview — re-runs automatically on any change ----
  const [pvModel, setPvModel] = useState("");
  const [pvKeyId, setPvKeyId] = useState("");
  const [pvStack, setPvStack] = useState(null);
  const [pvPickerOpen, setPvPickerOpen] = useState(false);
  const runPreview = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ preview: "1", model: pvModel, keyId: pvKeyId });
      const res = await fetch(`${API}?${qs}`);
      const data = await res.json();
      setPvStack(data.stack || []);
    } catch {
      showToast("Preview failed", "error");
    }
  }, [pvModel, pvKeyId, showToast]);

  useEffect(() => {
    if (loading) return;
    const t = setTimeout(runPreview, 400);
    return () => clearTimeout(t);
  }, [runPreview, loading, global_, userPrompts, variants, keyModelPrompts]);

  // Main list first: variants + Global. Per-key and model + key targets
  // fold into "More targets" so the main list stays focused on variants.
  const mainRows = rows.filter(
    (r) => r.coord.scope === "variant" || (r.coord.scope === "global" && !r.coord.keyId)
  );
  const foldedRows = rows.filter(
    (r) => (r.coord.scope === "global" && r.coord.keyId) || r.coord.scope === "model"
  );

  // One row card, shared by the main list and the folded targets below.
  const renderRow = ({ coord, entry }) => {
                const id = coordId(coord);
                const isEditing = editingCoordId === id;
                return (
                  <Card key={id} padding="sm" className={entry.enabled === false ? "opacity-70" : ""}>
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center gap-2">
                        {coord.scope === "global" ? (
                          <p className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold">
                            <span className="material-symbols-outlined text-[18px] text-text-muted">public</span>
                            Global
                          </p>
                        ) : coord.scope === "variant" ? (
                          <div className="min-w-0 flex-1">
                            <p className="break-all text-sm font-semibold text-text-main">{coord.name}</p>
                            <p className="break-all font-mono text-[12px] text-primary">{displayBacking(coord.model, nodePrefixes)}</p>
                          </div>
                        ) : (
                          <p className="min-w-0 flex-1 break-all font-mono text-[13px] text-primary">{coord.model}</p>
                        )}
                        <EntryBadge entry={entry} />
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-xs text-text-muted">
                          ~{estimateTokens(entryText(entry))} tokens
                        </span>
                        <span className="flex items-center gap-1 text-xs text-text-muted">
                          <span className="material-symbols-outlined text-[14px]">key</span>
                          {coord.keyId ? keyName(coord.keyId) : "All keys"}
                        </span>
                        {entry.templateName && (
                          <span className="text-xs text-text-muted">from template “{entry.templateName}”</span>
                        )}
                        {injectStats !== null && (coord.scope === "variant" || (statsByName[coordId(coord)]?.fires || 0) > 0) && (
                          <span className="text-xs text-text-muted">
                            {statsByName[coordId(coord)]?.fires || 0} fires · 14d
                          </span>
                        )}
                        <span className="flex-1" />
                        {coord.scope === "variant" && (
                          <button
                            type="button"
                            onClick={() => copyName(coord.name)}
                            title={translate("Copy name")}
                            className={`${actionBtnClass} ${copied === `name:${coord.name}` ? "text-emerald-500 hover:text-emerald-500" : ""}`}
                          >
                            <span className="material-symbols-outlined text-[16px]">
                              {copied === `name:${coord.name}` ? "check" : "content_copy"}
                            </span>
                            {copied === `name:${coord.name}` ? "Copied" : "Copy"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditingCoordId(isEditing ? null : id)}
                          title={translate(isEditing ? "Cancel" : "Edit")}
                          className={actionBtnClass}
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            {isEditing ? "close" : "edit"}
                          </span>
                          {isEditing ? "Cancel" : "Edit"}
                        </button>
                        <ConfirmButton
                          label="Delete"
                          icon="delete"
                          onConfirm={() => deleteCoord(coord)}
                        />
                      </div>
                    </div>
                    {isEditing && (
                      <div className="mt-3 border-t border-border-subtle pt-3">
                        <InjectionForm
                          key={`${id}-${entry.updatedAt || ""}`}
                          initialCoord={coord}
                          entryAt={entryAt}
                          keys={keys}
                          keyName={keyName}
                          modelOptions={modelOptions}
                          combos={combos}
                          variantNames={Object.keys(variants)}
                          templates={templates}
                          allowTemplateSource
                          lockSource
                          saving={saving === id}
                          onSave={(newCoord, fields) => saveInjection(coord, newCoord, fields)}
                          onClear={() => deleteCoord(coord)}
                          onCancel={() => setEditingCoordId(null)}
                        />
                      </div>
                    )}
                  </Card>
                );
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-4 sm:p-6">
      <div className="flex flex-col gap-3">
        <div className="flex items-start gap-3">
          <span
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl"
            style={{ backgroundColor: "#C084FC26", color: "#C084FC" }}
          >
            <span className="material-symbols-outlined text-[24px]">edit_note</span>
          </span>
          <div className="min-w-0">
            <h1 className="text-xl font-bold sm:text-2xl">Prompt Injection</h1>
            <p className="mt-0.5 text-sm text-text-muted">
              Attach a prompt to a custom name — call the name, get the prompt.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" icon="download" onClick={exportInjections}>
            Export
          </Button>
          <label className="inline-flex h-7 cursor-pointer items-center justify-center gap-2 rounded-[8px] border border-border px-3 text-xs font-semibold text-text-main transition-all duration-150 hover:border-brand-500/40 hover:bg-surface-2 active:scale-[0.97]">
            <span className="material-symbols-outlined text-[18px]">upload</span> Import
            <input
              type="file"
              accept="application/json"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.[0]) importInjections(e.target.files[0]);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </div>
      {msg && (
        <div className="fixed bottom-5 left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2">
          <p className={`rounded-lg border border-border-subtle bg-surface px-4 py-2.5 text-sm shadow-[var(--shadow-elev)] ${msg.type === "error" ? "text-red-400" : msg.type === "info" ? "text-text-muted" : "text-emerald-400"}`}>
            {msg.text}
          </p>
        </div>
      )}

      <datalist id="pi-model-names">
        {modelOptions.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>

      {loading ? (
        <p className="text-sm text-text-muted">Loading…</p>
      ) : (
        <>
          <section className="flex flex-col gap-3">
            <SectionTitle
              icon="edit_note"
              title="Templates"
              info={{
                title: "How Templates work",
                paras: [
                  "A template is a saved prompt in your library. It never runs on its own and has no target — it is just content, ready to reuse.",
                  "When you create an injection From template, the prompt is copied into that injection. Editing the injection afterwards does not change the template, and editing the template does not change injections already made from it.",
                ],
                bullets: [
                  "Good for: a persona you reuse across several models.",
                  "Good for: a prompt you are still drafting — keep it here until it is ready to attach.",
                  "To change a prompt everywhere, edit the template, then re-apply it to each injection.",
                ],
              }}
              action={
                <Button size="sm" icon="add" onClick={() => setEditingTemplate(null)} className="shrink-0 whitespace-nowrap">
                  New template
                </Button>
              }
            >
              Reusable prompts. Copy one into an injection — templates never run on their own.
            </SectionTitle>
            {templates.length === 0 ? (
              <>
                <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-4 py-6 text-center">
                  <span className="material-symbols-outlined text-[28px] text-text-muted">bookmarks</span>
                  <p className="text-sm text-text-muted">
                    No templates yet — save a prompt you reuse.
                  </p>
                </div>
                <div className="rounded-xl border border-border bg-surface px-4 py-3 text-sm text-text-muted">
                  {translate("Don't have a prompt yet? Browse prompt references at")}{" "}
                  <a href="https://github.com/togg53192-cmd/jailbreaks" target="_blank" rel="noopener" className="font-medium text-primary hover:underline">
                    github.com/togg53192-cmd/jailbreaks
                  </a>
                </div>
              </>
            ) : (
              <TemplateCarousel
                templates={templates}
                copiedId={copied}
                onCopy={(t) => copyPrompt(t, `tpl:${t.id}`)}
                onEdit={(t) => setEditingTemplate(t)}
                onDelete={(t) => del(`templateId=${encodeURIComponent(t.id)}`, `template-${t.id}`, "Template deleted")}
                usageCount={(t) => (usagesByName[t.name] || []).length}
              />
            )}
          </section>

          <section className="flex flex-col gap-3">
            <SectionTitle
              icon="tune"
              title="Prompt Rules"
              info={{
                title: "How Prompt Rules work",
                paras: [
                  "A Prompt Rule binds one prompt (either a dynamic Live Template or custom text) to multiple models and multiple API keys at once.",
                  "Live Reference: When bound to a Template, editing that template immediately updates the prompt across all models and keys bound to this rule.",
                  "Array Order: Rules are applied in the exact top-to-bottom order shown below. Use the Up/Down arrow buttons to adjust the sequence.",
                ],
                bullets: [
                  "Models: Choose specific models or wildcard '*' for all models.",
                  "API Keys: Choose specific keys or wildcard '*' for all keys.",
                  "Position: Prepend (top of system prompt) or Append (bottom of system prompt).",
                ],
              }}
              action={
                <Button size="sm" icon="add" onClick={() => setEditingRule(null)} className="shrink-0 whitespace-nowrap">
                  New rule
                </Button>
              }
            >
              Multi-model and multi-key prompt bindings. Injected in exact top-to-bottom array order.
            </SectionTitle>

            {rules.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-4 py-6 text-center">
                <span className="material-symbols-outlined text-[28px] text-text-muted">tune</span>
                <p className="text-sm text-text-muted">
                  No multi-target rules yet — create a rule to bind a prompt or template to multiple models and keys.
                </p>
                <Button size="sm" variant="outline" icon="add" onClick={() => setEditingRule(null)}>
                  Create first rule
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {rules.map((rule, idx) => (
                  <RuleCard
                    key={rule.id || idx}
                    rule={rule}
                    index={idx}
                    total={rules.length}
                    templates={templates}
                    keys={keys}
                    keyName={keyName}
                    onMove={moveRule}
                    onToggle={() => toggleRuleEnabled(rule)}
                    onEdit={() => setEditingRule(rule)}
                    onDelete={() => deleteRule(rule.id)}
                  />
                ))}
              </div>
            )}
          </section>
          <section className="flex flex-col gap-3">
            <SectionTitle
              icon="input"
              title="Injections"
              info={{
                title: "How Injections work",
                paras: [
                  "An injection attaches one prompt to one target: a custom variant name, or Global (every request), optionally narrowed to a single API key.",
                  "A variant is a custom name backed by exactly one provider/model. Picking the variant serves that model WITH the prompt; picking the raw model serves it WITHOUT any prompt — the original model name is never disturbed by an injection.",
                  "When a request arrives, matching injections stack least → most specific: Global → Key → Variant. A variant pick suppresses the model scopes: the variant is a different model identity, so the raw model's prompt must never leak into it.",
                ],
                bullets: [
                  "Single prompt — one system prompt, appended or prepended to the request's system text.",
                  "Chat script — scripted user/assistant turns inserted as if that conversation already happened.",
                  "One target holds exactly one injection; saving again replaces it.",
                  "A variant's name resolves through a single-member combo of the same name, created automatically — its backing is visible on the Combos page.",
                  "Renaming a variant moves its prompt and its combo; deleting it removes both.",
                  "Model + Key targets still exist for per-key overrides on a raw model.",
                ],
              }}
            >
              One prompt per target: a variant name or Global.
            </SectionTitle>
            <Card>
              <p className="mb-3 text-sm font-semibold">New injection</p>
              <InjectionForm
                key={createFormKey}
                initialCoord={{ scope: "variant", name: "", model: "" }}
                entryAt={entryAt}
                keys={keys}
                keyName={keyName}
                templates={templates}
                modelOptions={modelOptions}
                combos={combos}
                variantNames={Object.keys(variants)}
                allowTemplateSource
                saving={createSaving}
                onSave={async (coord, fields) => {
                  setCreateSaving(true);
                  try {
                    const ok = await saveInjection(null, coord, fields);
                    if (ok) setCreateFormKey((k) => k + 1);
                  } finally {
                    setCreateSaving(false);
                  }
                }}
              />
            </Card>
            <div className="flex flex-col gap-2">
              {mainRows.map(renderRow)}
              {foldedRows.length > 0 && (
                <details className="group" open={mainRows.length === 0}>
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 py-2 text-sm font-medium text-text-muted transition-colors hover:text-text-main">
                    <span className="material-symbols-outlined text-[18px] transition-transform group-open:rotate-90">chevron_right</span>
                    {translate("More targets")} ({foldedRows.length})
                  </summary>
                  <p className="pb-2 text-xs text-text-muted">{translate("Per-key and model + key targets.")}</p>
                  <div className="flex flex-col gap-2">
                    {foldedRows.map(renderRow)}
                  </div>
                </details>
              )}
              {rows.length === 0 && (
                <p className="text-sm text-text-muted">No injections yet — create one above.</p>
              )}
            </div>
          </section>

          <section className="flex flex-col gap-3">
            <SectionTitle
              icon="layers"
              title="Stack preview"
              info={{
                title: "How Stack Preview works",
                paras: [
                  "Stack Preview shows exactly which injections one request would receive, in stacking order — without sending anything. No model is called and nothing is billed.",
                  "Type a model name or pick one with Select, optionally choose an API key, and the list updates automatically.",
                ],
                bullets: [
                  "Verify a new injection lands on the right model and key.",
                  "See everything stacked on a model when it behaves unexpectedly.",
                  "Catch a misspelled model name — no match means no injection.",
                ],
              }}
            >
              Which injections one request gets, in order. Nothing is sent.
            </SectionTitle>
            <Card>
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap gap-2">
                  <input
                    value={pvModel}
                    onChange={(e) => setPvModel(e.target.value)}
                    placeholder="provider/model — e.g. dahl/deepseek-ai/DeepSeek-V4-Flash-0731"
                    list="pi-model-names"
                    className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[13px]"
                  />
                  <button type="button" onClick={() => setPvPickerOpen(true)} className={SELECT_BTN_CLASS}>
                    Select
                  </button>
                  <select
                    value={pvKeyId}
                    onChange={(e) => setPvKeyId(e.target.value)}
                    className="rounded-lg border border-border bg-surface px-3 py-2 text-sm"
                  >
                    <option value="">No key</option>
                    {keys.map((k) => (
                      <option key={k.id} value={k.id}>{keyName(k.id)}</option>
                    ))}
                  </select>
                </div>
                <ModelSelectModal
                  isOpen={pvPickerOpen}
                  onClose={() => setPvPickerOpen(false)}
                  onSelect={(m) => {
                    setPvModel(modelPickValue(m));
                    setPvPickerOpen(false);
                  }}
                  title="Select model"
                />
                {pvStack === null ? (
                  <p className="text-sm text-text-muted">…</p>
                ) : pvStack.length === 0 ? (
                  <p className="text-sm text-text-muted">This request receives no injection.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {pvStack.map((item, i) => (
                      <div key={i} className="flex items-start gap-2 rounded-lg bg-surface-2 px-3 py-2">
                        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-bold text-primary">
                          {i + 1}
                        </span>
                        <div className="min-w-0">
                          <p className="font-mono text-xs font-semibold text-primary">{item.name}</p>
                          <p className="line-clamp-2 text-xs text-text-muted">
                            {item.mode === "chat"
                              ? `${item.turns?.length || 0} scripted turns`
                              : item.text}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Card>
          </section>

          <section className="flex flex-col gap-3">
            <SectionTitle
              icon="science"
              title="Injection tester"
              info={{
                title: "How the Injection Tester works",
                paras: [
                  "The tester sends a real prompt through this router's /v1 endpoint using the client key you pick, to the model you pick — exactly like a real client request, injections included.",
                  "Single tests one model. VS sends the same prompt to two models side by side, so you can compare a model with an injection against one without.",
                  "The verdict badge reads the opening of the reply: REFUSED when it starts with a refusal, ANSWERED otherwise. It is a heuristic — the raw reply under it is what counts.",
                ],
                bullets: [
                  "The chosen key's token quotas and rate limits apply, just like a real request.",
                  "The preset chips fill the prompt box with common test asks — or type any prompt of your own.",
                ],
              }}
            >
              Send a real request, read the verdict — injections applied, like a client sees it.
            </SectionTitle>
            <Card>
              <InjectionTester />
            </Card>
          </section>

          <p className="text-center text-xs text-text-muted">
            Compression lives in <Link href="/dashboard/token-saver" className="underline">Token Saver</Link> —
            this page handles persona.
          </p>
        </>
      )}

      {editingTemplate !== undefined && (
        <TemplateModal
          template={editingTemplate}
          onClose={() => setEditingTemplate(undefined)}
          onSave={saveTemplate}
          saving={saving === "template"}
        />
      )}
      {editingRule !== undefined && (
        <RuleModal
          rule={editingRule}
          templates={templates}
          keys={keys}
          keyName={keyName}
          modelOptions={modelOptions}
          onClose={() => setEditingRule(undefined)}
          onSave={saveRule}
          saving={ruleSaving}
        />
      )}
      {importPreview && (
        <Modal
          isOpen
          onClose={() => setImportPreview(null)}
          title={translate("Import preview")}
          size="lg"
          bodyClassName="p-4 sm:p-6"
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setImportPreview(null)}>
                {translate("Cancel")}
              </Button>
              <Button
                size="sm"
                onClick={async () => {
                  const { data } = importPreview;
                  setImportPreview(null);
                  await applyImport(data);
                }}
              >
                {translate("Import")} ({importPreview.items.filter((i) => i.action !== "skip").length})
              </Button>
            </div>
          }
        >
          <div className="flex flex-col gap-3">
            <p className="text-sm text-text-muted">
              {translate("Review what will change before anything is applied. Skipped items will not be sent.")}
            </p>
            <ul className="flex flex-col gap-1.5">
              {importPreview.items.map((item, i) => (
                <li key={i} className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{item.name}</span>
                    <span className="block text-xs text-text-muted">{item.coord}</span>
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      item.action === "new"
                        ? "bg-emerald-500/10 text-emerald-500"
                        : item.action === "overwrite"
                          ? "bg-amber-500/10 text-amber-500"
                          : "bg-surface-2 text-text-muted"
                    }`}
                  >
                    {item.action === "new"
                      ? translate("New")
                      : item.action === "overwrite"
                        ? translate("Overwrite")
                        : `${translate("Skipped")}${item.reason ? ` · ${translate(item.reason)}` : ""}`}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-text-muted">{translate("Server validation still applies")}</p>
          </div>
        </Modal>
      )}
    </div>
  );
}
