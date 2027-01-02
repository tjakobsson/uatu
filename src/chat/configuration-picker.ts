import { onUiModeChange, uiMode, type UiMode } from "../shell/ui-mode";
import { attachOverflowCue, syncOverflowCue } from "../shared/overflow-cue";
import { layoutViewportSize, mayBeTyping, pageMagnification, screenViewportFrom } from "../shared/visual-viewport";
import { loginActionElement, type LoginAction } from "./login-action";
import type {
  ChatAgent,
  ChatCapability,
  ChatMode,
  ChatModel,
  ConversationConfiguration,
  ModelSelection,
} from "./types";

export type ModelGroup = {
  provider: string;
  providerId: string;
  models: ChatModel[];
};

export function filterChatModels(models: ChatModel[], query: string): ChatModel[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...models];
  return models.filter(model => [
    model.name,
    model.provider,
    model.selection.providerId,
    model.selection.modelId,
  ].some(value => value.toLocaleLowerCase().includes(needle)));
}

export function groupChatModels(models: ChatModel[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    const key = `${model.selection.providerId}\u0000${model.provider}`;
    const group = groups.get(key);
    if (group) group.models.push(model);
    else groups.set(key, {
      provider: model.provider,
      providerId: model.selection.providerId,
      models: [model],
    });
  }
  return [...groups.values()];
}

/** `grouped`: for a row under its provider's heading, which need not repeat the provider. */
export function modelIdentityLabel(model: ChatModel, grouped = false): string {
  const detail = model.detail ?? (grouped ? model.selection.modelId : `${model.provider} · ${model.selection.providerId}/${model.selection.modelId}`);
  if (!model.contextWindow) return detail;
  if (model.contextLimit === undefined) return `${detail} · Limit unavailable`;
  if (detail.includes("estimated context")) return detail;
  const label = model.contextWindow.source === "estimate" ? "Estimated limit" : model.contextWindow.freshness === "cached" ? "Cached limit" : "Context window";
  return `${detail} · ${label}: ${model.contextLimit.toLocaleString()} tokens`;
}

// Mode and reasoning share a row, where a longer label would lose its end.
const AGENT_DECIDES = "Agent decides";

export function agentControlledModelLabel(agentName?: string): string {
  return `Let ${agentName || "the agent"} choose`;
}

/** What the composer says for {@link agentControlledModelLabel}: its header names the agent already. */
export const AUTO_MODEL_LABEL = "Auto";

/**
 * Touch's one-line summary of [model, mode, reasoning, scope]. The parts after
 * the model drop out, last first, where the line is too narrow, and only then
 * is the model's name shortened (styles.css, .chat-inline-configuration).
 */
export function renderInlineConfiguration(element: HTMLElement, [model = "", ...rest]: string[]): void {
  const parts = rest.filter(Boolean);
  const text = [model, ...parts].filter(Boolean).join(" · ");
  if (element.textContent === text) return;
  const part = (className: string, content: string) => {
    const span = element.ownerDocument.createElement("span");
    span.className = className;
    span.textContent = content;
    return span;
  };
  element.replaceChildren(...model ? [part("chat-inline-model", model)] : [],
    ...parts.map((value, index) => part("chat-inline-part", model || index ? ` · ${value}` : value)));
}

export function modelResultCountLabel(count: number): string {
  return `${count} ${count === 1 ? "model" : "models"}`;
}

export function configurationOptionLabel(value: string): string {
  if (!value) return value;
  // "xhigh" is Claude's abbreviation for the effort tier above high; no
  // casing rule can recover the words, so it is named here.
  if (value === "xhigh") return "Extra high";
  // Wire values arrive as lowercase words ("build") or camelCase
  // ("acceptEdits"); both read as sentence case ("Build", "Accept edits").
  const spaced = value.replace(/([a-z0-9])([A-Z])/g, (_match, before: string, after: string) => `${before} ${after.toLocaleLowerCase()}`);
  return spaced.charAt(0).toLocaleUpperCase() + spaced.slice(1);
}

type Rect = Pick<DOMRect, "top" | "right" | "bottom" | "left" | "width" | "height">;

export type PickerGeometryInput = {
  mode: UiMode;
  surface: Rect;
  /** What the surface keeps clear at its edges for the device: its padding,
   *  and at the top what a status cluster beside its header takes below that.
   *  The touch sheet takes the box inside, so its controls stay out from
   *  under a status column as the surface's do. */
  surfacePadding?: { top: number; right: number; left: number };
  trigger: Rect;
  layoutHeight: number;
  /** The root's text size, which the dialog's own heights follow. */
  rootFontSize?: number;
  visualTop: number;
  visualHeight: number;
  /** The bar along the screen's bottom edge, if one shows. A sheet that stands on it covers it. */
  bottomBar?: Pick<Rect, "top" | "bottom">;
};

export type PickerGeometry = {
  presentation: UiMode;
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
  /** The touch sheet reaches the screen's bottom edge, and with it the device's inset there. */
  coversBar?: boolean;
};

const DIALOG_GAP = 8;
const DESKTOP_WIDTH = 420;
const DESKTOP_MAX_REM = 30;
// The search, the footer and about three models. A Chat too short for that, as
// beside a tall terminal, does not bound the dialog: it stands on the window.
const DESKTOP_MIN_REM = 26;

export function chatConfigurationPickerGeometry(input: PickerGeometryInput): PickerGeometry {
  const surfaceLeft = Math.max(0, input.surface.left);
  const surfaceRight = Math.max(surfaceLeft, input.surface.right);
  if (input.mode === "touch") {
    const padding = input.surfacePadding ?? { top: 0, right: 0, left: 0 };
    const contentLeft = surfaceLeft + Math.max(0, padding.left);
    const contentRight = Math.max(contentLeft, surfaceRight - Math.max(0, padding.right));
    const visualBottom = input.visualTop + input.visualHeight;
    const usableTop = Math.max(input.visualTop, input.surface.top + Math.max(0, padding.top));
    const bar = input.bottomBar;
    const coversBar = bar !== undefined && bar.bottom > bar.top && Math.abs(bar.top - input.surface.bottom) <= 2 && bar.bottom <= visualBottom + 1;
    const usableBottom = Math.max(usableTop, Math.min(visualBottom, coversBar ? bar.bottom : input.surface.bottom));
    return {
      presentation: "touch",
      left: contentLeft,
      width: contentRight - contentLeft,
      bottom: Math.max(0, input.layoutHeight - usableBottom),
      maxHeight: Math.max(0, usableBottom - usableTop),
      ...(coversBar ? { coversBar } : {}),
    };
  }

  const width = Math.min(DESKTOP_WIDTH, Math.max(0, surfaceRight - surfaceLeft - DIALOG_GAP * 2));
  const minimumLeft = surfaceLeft + DIALOG_GAP;
  const maximumLeft = Math.max(minimumLeft, surfaceRight - DIALOG_GAP - width);
  const left = Math.min(maximumLeft, Math.max(minimumLeft, input.trigger.right - width));
  const rem = input.rootFontSize ?? 16;
  const above = input.trigger.top - input.surface.top - DIALOG_GAP * 2;
  const room = above >= DESKTOP_MIN_REM * rem ? above : Math.max(0, input.layoutHeight - DIALOG_GAP * 2);
  const maxHeight = Math.min(DESKTOP_MAX_REM * rem, room);
  // On the control, or lower where the window's top would cut it.
  const bottom = Math.min(input.layoutHeight - input.trigger.top + DIALOG_GAP, input.layoutHeight - DIALOG_GAP - maxHeight);
  return { presentation: "desktop", left, width, bottom: Math.max(0, bottom), maxHeight };
}

export type ChatConfigurationPickerState = {
  agent?: Pick<ChatAgent, "name" | "capabilities">;
  models: ChatModel[];
  modes: ChatMode[];
  configuration: ConversationConfiguration;
  // What the conversation already runs. Such a value stays with it: a prompt
  // that names none keeps it, so the agent cannot be left to choose again.
  effective?: ConversationConfiguration;
  // What an empty model list says instead of "No models are available":
  // why it is empty, and how to fix it.
  emptyNotice?: { message: string; action?: LoginAction };
};

export type ChatConfigurationPickerElements = {
  dialog: HTMLDialogElement;
  trigger: HTMLElement;
  surface: HTMLElement;
  search: HTMLInputElement;
  modelsSection: HTMLElement;
  models: HTMLElement;
  resultStatus: HTMLElement;
  empty: HTMLElement;
  done: HTMLButtonElement;
  /** The touch tab bar. */
  bottomBar?: HTMLElement;
  modeSection?: HTMLElement;
  modeSelect?: HTMLSelectElement;
  variantSection?: HTMLElement;
  variantSelect?: HTMLSelectElement;
  touchInitialFocus?: HTMLElement;
};

export type ChatConfigurationPickerCallbacks = {
  onModel: (selection: ModelSelection | undefined) => void;
  onMode: (mode: string | undefined) => void;
  onVariant: (variant: string | undefined) => void;
};

type PickerEnvironment = {
  mode: () => UiMode;
  onModeChange: (listener: (mode: UiMode) => void) => () => void;
  visualViewport: () => (Pick<VisualViewport, "height" | "offsetTop" | "addEventListener" | "removeEventListener"> & { scale?: number }) | null;
  /** How far the page is magnified past its resting scale. Absent, the viewport's own scale is read. */
  magnification?: () => number;
  typing?: () => boolean | undefined;
  layoutHeight: () => number;
  addResizeListener: (listener: () => void) => void;
  removeResizeListener: (listener: () => void) => void;
  defer: (callback: () => void) => void;
};

export type ChatConfigurationPickerOptions = {
  environment?: Partial<PickerEnvironment>;
};

export type ChatConfigurationPickerController = {
  open(): void;
  close(): void;
  update(state: ChatConfigurationPickerState): void;
  destroy(): void;
};

function sameModel(left: ModelSelection | undefined, right: ModelSelection | undefined): boolean {
  return left?.providerId === right?.providerId && left?.modelId === right?.modelId;
}

function declares(state: ChatConfigurationPickerState, capability: ChatCapability): boolean {
  return state.agent?.capabilities.includes(capability) ?? true;
}

function setSectionVisible(section: HTMLElement | undefined, visible: boolean): void {
  if (section) section.hidden = !visible;
}

function addOption(select: HTMLSelectElement, label: string, value: string, disabled = false): HTMLOptionElement {
  const option = select.ownerDocument.createElement("option");
  option.textContent = label;
  option.value = value;
  option.disabled = disabled;
  select.append(option);
  return option;
}

function selectOption(select: HTMLSelectElement, value: string): void {
  for (const option of select.options) option.selected = option.value === value;
}

function selectedValue(select: HTMLSelectElement | undefined): string | undefined {
  if (!select) return undefined;
  return select.value || [...select.options].find(option => option.selected)?.value || undefined;
}

export function createChatConfigurationPicker(
  elements: ChatConfigurationPickerElements,
  callbacks: ChatConfigurationPickerCallbacks,
  options: ChatConfigurationPickerOptions = {},
): ChatConfigurationPickerController {
  attachOverflowCue([elements.models]);
  const browser = typeof window === "undefined" ? null : window;
  const environment: PickerEnvironment = {
    mode: options.environment?.mode ?? uiMode,
    onModeChange: options.environment?.onModeChange ?? onUiModeChange,
    visualViewport: options.environment?.visualViewport ?? (() => browser?.visualViewport ?? null),
    layoutHeight: options.environment?.layoutHeight ?? (() => browser ? layoutViewportSize(browser).height : 0),
    // A supplied viewport is read by its own scale unless it says otherwise.
    magnification: options.environment?.magnification
      ?? (options.environment?.visualViewport || !browser ? undefined : () => pageMagnification(browser)),
    // Whether a keyboard can be up at all; a supplied viewport is read as given.
    typing: options.environment?.typing
      ?? (options.environment?.visualViewport || !browser ? undefined : () => mayBeTyping(browser)),
    addResizeListener: options.environment?.addResizeListener ?? (listener => browser?.addEventListener("resize", listener)),
    removeResizeListener: options.environment?.removeResizeListener ?? (listener => browser?.removeEventListener("resize", listener)),
    defer: options.environment?.defer ?? (callback => requestAnimationFrame(callback)),
  };

  let state: ChatConfigurationPickerState = { models: [], modes: [], configuration: {} };
  let open = false;
  let activeModelValue = "";

  const selectableRows = (): HTMLButtonElement[] => [...elements.models.querySelectorAll<HTMLButtonElement>(
    "button[data-model-value]",
  )].filter(row => !row.disabled);

  const focusRow = (index: number): void => {
    const rows = selectableRows();
    if (rows.length === 0) return;
    const wrapped = (index + rows.length) % rows.length;
    rows.forEach((row, candidate) => { row.tabIndex = candidate === wrapped ? 0 : -1; });
    activeModelValue = rows[wrapped]!.dataset.modelValue ?? "";
    rows[wrapped]!.focus();
  };

  const makeModelRow = (
    primary: string,
    secondary: string | { shown: string; spoken: string },
    value: string,
    selected: boolean,
    disabled: boolean,
    onSelect?: () => void,
    title?: string,
  ): HTMLButtonElement => {
    const button = elements.dialog.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "chat-configuration-model";
    button.dataset.modelValue = value;
    button.disabled = disabled;
    button.setAttribute("aria-pressed", String(selected));

    const name = button.ownerDocument.createElement("span");
    name.className = "chat-configuration-model-name";
    name.textContent = primary;
    const identity = button.ownerDocument.createElement("span");
    identity.className = "chat-configuration-model-identity";
    identity.textContent = typeof secondary === "string" ? secondary : secondary.shown;
    button.append(name, identity);
    if (selected) {
      const marker = button.ownerDocument.createElement("span");
      marker.className = "chat-configuration-model-selected";
      marker.textContent = "Selected";
      button.append(marker);
    }
    button.setAttribute("aria-label", [primary, typeof secondary === "string" ? secondary : secondary.spoken, selected ? "selected" : ""].filter(Boolean).join(", "));
    if (title) button.title = title;
    if (title) button.title = title;
    if (onSelect) button.addEventListener("click", onSelect);
    return button;
  };

  const typedProviderId = (): string =>
    state.models.find(model => model.default)?.selection.providerId ?? state.models[0]?.selection.providerId ?? "custom";

  // Built once and re-appended: a render while the user is mid-way through
  // typing an id (a configuration event, a keystroke in the search box) must
  // not wipe the field or drop focus.
  let typedIdRow: HTMLElement | undefined;
  const makeTypedIdRow = (): HTMLElement => {
    if (typedIdRow) return typedIdRow;
    const doc = elements.dialog.ownerDocument;
    const form = doc.createElement("form");
    form.className = "chat-configuration-custom-model";
    form.dataset.customModelForm = "";
    const heading = doc.createElement("h3");
    heading.textContent = "Model id";
    const label = doc.createElement("label");
    label.className = "chat-configuration-custom-model-field";
    const caption = doc.createElement("span");
    caption.className = "sr-only";
    caption.textContent = "Model id";
    const input = doc.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "Type a model id the list does not offer";
    input.dataset.customModelInput = "";
    input.setAttribute("aria-label", "Model id");
    label.append(caption, input);
    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.textContent = "Use";
    submit.dataset.customModelSubmit = "";
    form.append(heading, label, submit);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const modelId = input.value.trim();
      if (!modelId || /\s/.test(modelId) || modelId.length > 200) {
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }
      input.removeAttribute("aria-invalid");
      const selection: ModelSelection = { providerId: typedProviderId(), modelId };
      const changed = !sameModel(state.configuration.model, selection);
      state = { ...state, configuration: { ...state.configuration, model: selection, variant: changed ? undefined : state.configuration.variant } };
      callbacks.onModel(selection);
      input.value = "";
      renderModels();
    });
    typedIdRow = form;
    return form;
  };

  const renderFooter = (): void => {
    const modeAvailable = declares(state, "modes") && state.modes.length > 0;
    setSectionVisible(elements.modeSection, modeAvailable);
    if (elements.modeSelect) {
      elements.modeSelect.replaceChildren();
      if (modeAvailable) {
        const defaultMode = state.modes.find(mode => mode.default);
        if (!defaultMode && (!state.configuration.mode || !state.effective?.mode)) addOption(elements.modeSelect, AGENT_DECIDES, "");
        for (const mode of state.modes) {
          const option = addOption(elements.modeSelect, configurationOptionLabel(mode.name), mode.name);
          if (mode.description) option.title = mode.description;
        }
        const selectedMode = state.configuration.mode;
        if (selectedMode && !state.modes.some(mode => mode.name === selectedMode)) {
          addOption(elements.modeSelect, `${configurationOptionLabel(selectedMode)} (current, unavailable)`, selectedMode, true);
        }
        selectOption(elements.modeSelect, selectedMode ?? defaultMode?.name ?? "");
      }
    }

    // While no model is chosen, the declared default IS the active model:
    // its effort levels are the ones a prompt would actually run under.
    const displayedModel = state.configuration.model
      ? state.models.find(model => sameModel(model.selection, state.configuration.model))
      : state.models.find(model => model.default);
    const variants = displayedModel?.variants ?? [];
    const variantAvailable = declares(state, "variants") && variants.length > 0;
    setSectionVisible(elements.variantSection, variantAvailable);
    if (elements.variantSelect) {
      elements.variantSelect.replaceChildren();
      if (variantAvailable) {
        const kept = state.effective?.variant && sameModel(state.configuration.model, state.effective.model);
        if (!state.configuration.variant || !kept) addOption(elements.variantSelect, AGENT_DECIDES, "");
        for (const variant of variants) addOption(elements.variantSelect, configurationOptionLabel(variant), variant);
        const selectedVariant = state.configuration.variant;
        if (selectedVariant && !variants.includes(selectedVariant)) {
          addOption(elements.variantSelect, `${configurationOptionLabel(selectedVariant)} (current, unavailable)`, selectedVariant, true);
        }
        selectOption(elements.variantSelect, selectedVariant ?? "");
      }
    }
  };

  // Rows are rebuilt on every change; the one that held focus gets it back.
  const renderModels = (): void => {
    const active = elements.dialog.ownerDocument.activeElement as HTMLElement | null;
    const focused = active && elements.models.contains(active) ? active.dataset.modelValue : undefined;
    const top = elements.models.scrollTop;
    renderModelRows();
    if (focused === undefined) return;
    elements.models.scrollTop = top;
    const row = selectableRows().find(candidate => candidate.dataset.modelValue === focused);
    if (!row) return;
    for (const candidate of selectableRows()) candidate.tabIndex = candidate === row ? 0 : -1;
    activeModelValue = focused;
    row.focus({ preventScroll: true });
  };

  const renderModelRows = (): void => {
    const modelAvailable = declares(state, "models");
    setSectionVisible(elements.modelsSection, modelAvailable);
    elements.models.replaceChildren();
    if (!modelAvailable) {
      elements.resultStatus.textContent = "";
      elements.empty.hidden = true;
      renderFooter();
      return;
    }

    const selected = state.configuration.model;
    const defaultModel = state.models.find(model => model.default);
    // The default entry is searchable like any other; it renders pinned
    // above the provider groups whenever the search does not exclude it.
    const filtered = filterChatModels(state.models, elements.search.value);
    const defaultVisible = defaultModel !== undefined && filtered.includes(defaultModel);
    if (defaultVisible || !elements.search.value.trim()) {
      if (defaultModel) {
        elements.models.append(makeModelRow(
          defaultModel.name,
          modelIdentityLabel(defaultModel),
          `${defaultModel.selection.providerId}/${defaultModel.selection.modelId}`,
          !selected || sameModel(defaultModel.selection, selected),
          false,
          () => {
            state = { ...state, configuration: { ...state.configuration, model: defaultModel.selection } };
            callbacks.onModel(defaultModel.selection);
            renderModels();
          },
        ));
      } else if (!state.effective?.model || !selected) {
        elements.models.append(makeModelRow(
          agentControlledModelLabel(state.agent?.name),
          "Auto · agent-controlled model",
          "",
          !selected,
          false,
          () => {
            state = { ...state, configuration: { ...state.configuration, model: undefined, variant: undefined } };
            callbacks.onModel(undefined);
            renderModels();
          },
        ));
      } else if (state.models.length > 0) {
        // Where the row would be: why it is not offered.
        const note = elements.dialog.ownerDocument.createElement("p");
        note.className = "chat-configuration-note";
        note.textContent = `To let ${state.agent?.name ?? "the agent"} choose, start a new conversation.`;
        elements.models.append(note);
      }
    }

    const selectedAvailable = !selected || state.models.some(model => sameModel(model.selection, selected));
    const typedIds = declares(state, "custom-model-id");
    if (selected && !selectedAvailable) {
      // Under an agent that runs typed ids, an unlisted selection is the
      // user's own entry, not a model that went away.
      elements.models.append(makeModelRow(
        typedIds ? selected.modelId : `${selected.providerId}/${selected.modelId}`,
        typedIds ? "Typed model id" : "Current model, unavailable",
        `${selected.providerId}/${selected.modelId}`,
        true,
        true,
      ));
    }

    for (const group of groupChatModels(filtered.filter(model => !model.default))) {
      const section = elements.dialog.ownerDocument.createElement("section");
      section.className = "chat-configuration-provider";
      section.dataset.providerId = group.providerId;
      const heading = section.ownerDocument.createElement("h3");
      heading.textContent = group.provider;
      section.append(heading);
      for (const model of group.models) {
        const value = `${model.selection.providerId}/${model.selection.modelId}`;
        section.append(makeModelRow(
          model.name,
          { shown: modelIdentityLabel(model, true), spoken: modelIdentityLabel(model) },
          value,
          sameModel(model.selection, selected),
          false,
          () => {
            const changed = !sameModel(state.configuration.model, model.selection);
                  state = {
              ...state,
              configuration: {
                ...state.configuration,
                model: model.selection,
                variant: changed ? undefined : state.configuration.variant,
              },
            };
            callbacks.onModel(model.selection);
            renderModels();
          },
          model.resolvesTo ? `${model.selection.providerId}/${model.selection.modelId} → ${model.resolvesTo.modelId}` : `${model.selection.providerId}/${model.selection.modelId}`,
        ));
      }
      elements.models.append(section);
    }

    // The typed-id row sits after every listed group and survives the
    // search: it exists for the id the list does not have (D3). The id goes
    // to the agent verbatim; its acceptance or rejection is reported on the
    // turn, and its context window stays unknown until the agent says.
    if (typedIds) elements.models.append(makeTypedIdRow());

    elements.resultStatus.textContent = modelResultCountLabel(filtered.length);
    elements.empty.hidden = filtered.length !== 0;
    if (filtered.length === 0) {
      if (state.models.length === 0 && state.emptyNotice) {
        const text = elements.empty.ownerDocument.createElement("span");
        text.textContent = state.emptyNotice.message;
        elements.empty.replaceChildren(text);
        if (state.emptyNotice.action) elements.empty.append(" ", loginActionElement(elements.empty.ownerDocument, state.emptyNotice.action));
      } else {
        elements.empty.textContent = state.models.length === 0
          ? "No models are available."
          : "No models match your search.";
      }
    }

    const rows = selectableRows();
    const activeIndex = rows.findIndex(row => row.dataset.modelValue === activeModelValue);
    rows.forEach((row, index) => { row.tabIndex = index === Math.max(0, activeIndex) ? 0 : -1; });
    activeModelValue = rows[Math.max(0, activeIndex)]?.dataset.modelValue ?? "";
    renderFooter();
    syncOverflowCue(elements.models);
  };

  const applyGeometry = (): void => {
    if (!open) return;
    // The visible band with any page zoom taken out, as the Chat surface it
    // is clamped to reads it. Only the vertical band is used here.
    const viewport = environment.visualViewport();
    const layoutHeight = environment.layoutHeight();
    const screen = screenViewportFrom(viewport ? { height: viewport.height, offsetTop: viewport.offsetTop, scale: viewport.scale } : null,
      { width: 0, height: layoutHeight, magnification: environment.magnification?.(), typing: environment.typing?.() });
    // ChatViewportController already sizes the touch surface above the visible
    // tab bar and its safe area, reclaiming that space when the keyboard covers
    // it. Clamp to that surface instead of subtracting the inset a second time.
    const surfaceStyle = typeof getComputedStyle === "function" ? getComputedStyle(elements.surface) : null;
    const px = (value: string | undefined) => Number.parseFloat(value ?? "") || 0;
    const geometry = chatConfigurationPickerGeometry({
      mode: environment.mode(),
      surface: elements.surface.getBoundingClientRect(),
      surfacePadding: {
        // Beside the status cluster the surface pads less than the top inset,
        // its header sharing the band with the cluster. A sheet as wide as the
        // surface cannot: it starts below the cluster, which is this much
        // further down (0 in a pane under Preview).
        top: px(surfaceStyle?.paddingTop) + px(surfaceStyle?.getPropertyValue("--status-corner-height")),
        right: px(surfaceStyle?.paddingRight),
        left: px(surfaceStyle?.paddingLeft),
      },
      trigger: elements.trigger.getBoundingClientRect(),
      layoutHeight,
      rootFontSize: surfaceStyle ? px(getComputedStyle(document.documentElement).fontSize) || 16 : 16,
      visualTop: screen.top,
      visualHeight: screen.height,
      bottomBar: elements.bottomBar?.getBoundingClientRect(),
    });
    elements.dialog.dataset.presentation = geometry.presentation;
    elements.dialog.style.setProperty("--chat-configuration-left", `${geometry.left}px`);
    elements.dialog.style.setProperty("--chat-configuration-width", `${geometry.width}px`);
    elements.dialog.style.setProperty("--chat-configuration-bottom", `${geometry.bottom}px`);
    elements.dialog.style.setProperty("--chat-configuration-max-height", `${geometry.maxHeight}px`);
    elements.dialog.style.setProperty("--chat-configuration-inset-bottom", geometry.coversBar ? "var(--usable-bottom)" : "0px");
    elements.dialog.toggleAttribute("data-covers-bar", geometry.coversBar === true);
    syncOverflowCue(elements.models);
  };

  const finishClose = (): void => {
    if (!open) return;
    open = false;
    elements.search.value = "";
    activeModelValue = "";
    elements.dialog.style.removeProperty("--chat-configuration-held-height");
    elements.trigger.setAttribute("aria-expanded", "false");
    renderModels();
    // Focus goes back to the trigger only if it has nowhere else to be. The
    // native `close()` already restores it there synchronously and this
    // `close` event lands a task later — by which time a user who tapped
    // Done and then the composer has moved on, and refocusing the trigger
    // would take that tap away from them.
    const doc = elements.trigger.ownerDocument;
    const active = doc.activeElement;
    const stranded = !active || active === doc.body || elements.dialog.contains(active);
    const invoker = elements.trigger;
    if (stranded && doc.body.contains(invoker)) invoker.focus();
  };

  const close = (): void => {
    if (!open) return;
    if (typeof elements.dialog.close === "function") elements.dialog.close();
    else {
      elements.dialog.removeAttribute("open");
      finishClose();
    }
  };

  const onDialogKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...elements.dialog.querySelectorAll<HTMLElement>(
      "button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex='-1'])",
    )].filter(element => !element.hidden && !element.closest("[hidden]"));
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && elements.dialog.ownerDocument.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && elements.dialog.ownerDocument.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const onSearchKeydown = (event: KeyboardEvent): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(event.key === "ArrowDown" ? 0 : selectableRows().length - 1);
    } else if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (!elements.search.value.trim() || selectableRows().length === 0) return;
      focusRow(0);
      selectableRows()[0]!.click();
    }
  };

  const onModelsKeydown = (event: KeyboardEvent): void => {
    const target = (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-model-value]");
    if (!target || target.disabled) return;
    const rows = selectableRows();
    const index = rows.indexOf(target);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(index + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      target.click();
    }
  };

  const onCancel = (event: Event): void => {
    event.preventDefault();
    close();
  };
  const onBackdropClick = (event: MouseEvent): void => {
    if (event.target === elements.dialog) close();
  };
  const onSearch = (): void => {
    // The dialog stands on its bottom edge: fewer matches must not move the
    // field being typed in, so it keeps the height it had.
    if (!elements.dialog.style.getPropertyValue("--chat-configuration-held-height")) {
      elements.dialog.style.setProperty("--chat-configuration-held-height", `${elements.dialog.clientHeight}px`);
    }
    activeModelValue = "";
    renderModels();
  };
  const onMode = (): void => {
    const mode = selectedValue(elements.modeSelect);
    if (mode && !state.modes.some(candidate => candidate.name === mode)) return;
    state = { ...state, configuration: { ...state.configuration, mode } };
    callbacks.onMode(mode);
    renderFooter();
  };
  const onVariant = (): void => {
    const variant = selectedValue(elements.variantSelect);
    const model = state.configuration.model
      ? state.models.find(candidate => sameModel(candidate.selection, state.configuration.model))
      : state.models.find(candidate => candidate.default);
    if (variant && !model?.variants?.includes(variant)) return;
    state = { ...state, configuration: { ...state.configuration, variant } };
    callbacks.onVariant(variant);
    renderFooter();
  };

  elements.done.addEventListener("click", close);
  elements.dialog.addEventListener("close", finishClose);
  elements.dialog.addEventListener("cancel", onCancel);
  elements.dialog.addEventListener("click", onBackdropClick);
  elements.dialog.addEventListener("keydown", onDialogKeydown);
  elements.search.addEventListener("input", onSearch);
  elements.search.addEventListener("keydown", onSearchKeydown);
  elements.models.addEventListener("keydown", onModelsKeydown);
  elements.modeSelect?.addEventListener("change", onMode);
  elements.variantSelect?.addEventListener("change", onVariant);
  const viewport = environment.visualViewport();
  viewport?.addEventListener("resize", applyGeometry);
  viewport?.addEventListener("scroll", applyGeometry);
  environment.addResizeListener(applyGeometry);
  // Chat applies viewport changes on its next animation frame. Re-read the
  // resulting surface rather than retaining its pre-resize rectangle.
  const surfaceObserver = typeof ResizeObserver === "function" ? new ResizeObserver(applyGeometry) : null;
  surfaceObserver?.observe(elements.surface);
  const releaseMode = environment.onModeChange(applyGeometry);

  renderModels();

  return {
    open: () => {
      if (open) return;
      open = true;
      elements.trigger.setAttribute("aria-expanded", "true");
      renderModels();
      applyGeometry();
      if (typeof elements.dialog.showModal === "function") elements.dialog.showModal();
      else elements.dialog.setAttribute("open", "");
      environment.defer(() => {
        if (!open) return;
        if (environment.mode() === "touch") (elements.touchInitialFocus ?? elements.done).focus();
        else elements.search.focus();
      });
    },
    close,
    update: nextState => {
      state = {
        ...nextState,
        configuration: { ...nextState.configuration },
      };
      renderModels();
      applyGeometry();
    },
    destroy: () => {
      close();
      elements.done.removeEventListener("click", close);
      elements.dialog.removeEventListener("close", finishClose);
      elements.dialog.removeEventListener("cancel", onCancel);
      elements.dialog.removeEventListener("click", onBackdropClick);
      elements.dialog.removeEventListener("keydown", onDialogKeydown);
      elements.search.removeEventListener("input", onSearch);
      elements.search.removeEventListener("keydown", onSearchKeydown);
      elements.models.removeEventListener("keydown", onModelsKeydown);
      elements.modeSelect?.removeEventListener("change", onMode);
      elements.variantSelect?.removeEventListener("change", onVariant);
      viewport?.removeEventListener("resize", applyGeometry);
      viewport?.removeEventListener("scroll", applyGeometry);
      environment.removeResizeListener(applyGeometry);
      surfaceObserver?.disconnect();
      releaseMode();
    },
  };
}
