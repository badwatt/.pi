/** The `/usage` provider picker component. */
import { DynamicBorder, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Input, Spacer, Text, type Focusable, type TUI } from "@earendil-works/pi-tui";
import {
  clampPercent,
  colorForPercent,
  formatPercent,
  formatQuota,
  type ProviderKey,
  type UsageByProvider,
  type UsageData,
} from "./core.js";
import { PROVIDER_LABELS, PROVIDERS, formatAccountBalance, formatAccountSpend } from "./providers.js";

interface SubscriptionItem {
  name: string;
  provider: ProviderKey;
  data: UsageData;
  isActive: boolean;
}

export class UsageSelectorComponent extends Container implements Focusable {
  private readonly searchInput: Input;
  private readonly listContainer: Container;
  private readonly hintText: Text;
  private readonly requestController = new AbortController();
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly onCancelCallback: () => void;
  private readonly activeProvider: ProviderKey | null;
  private readonly fetchAllFn: (signal: AbortSignal) => Promise<UsageByProvider>;
  private allItems: SubscriptionItem[] = [];
  private filteredItems: SubscriptionItem[] = [];
  private selectedIndex = 0;
  private viewportStart = 0;
  private loading = true;
  private hint: "loading" | "ready" | "error" = "loading";
  private disposed = false;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    activeProvider: ProviderKey | null,
    fetchAll: (signal: AbortSignal) => Promise<UsageByProvider>,
    onCancel: () => void,
  ) {
    super();
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.activeProvider = activeProvider;
    this.fetchAllFn = fetchAll;
    this.onCancelCallback = onCancel;

    this.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
    this.addChild(new Spacer(1));
    this.hintText = new Text("", 0, 0);
    this.addChild(this.hintText);
    this.addChild(new Spacer(1));
    this.searchInput = new Input();
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));
    this.listContainer = new Container();
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

    this.updateHint();
    this.updateList();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const results = await this.fetchAllFn(this.requestController.signal);
      if (this.disposed || this.requestController.signal.aborted) return;
      this.loading = false;
      this.hint = "ready";
      this.buildItems(results);
    } catch {
      if (this.disposed || this.requestController.signal.aborted) return;
      this.loading = false;
      this.hint = "error";
    }
    this.updateHint();
    this.updateList();
    this.tui.requestRender();
  }

  private updateHint(): void {
    if (this.hint === "loading") {
      this.hintText.setText(this.theme.fg("dim", "Fetching quota, balance, and spend from configured providers…"));
    } else if (this.hint === "error") {
      this.hintText.setText(this.theme.fg("error", "Failed to fetch usage data"));
    } else {
      this.hintText.setText(
        this.theme.fg("muted", "Only showing configured usage providers. ") +
          this.theme.fg("dim", "✓ = active provider"),
      );
    }
  }

  private buildItems(results: UsageByProvider): void {
    this.allItems = PROVIDERS.flatMap((provider) => {
      const data = results[provider];
      return data
        ? [{
            name: PROVIDER_LABELS[provider],
            provider,
            data,
            isActive: this.activeProvider === provider,
          }]
        : [];
    });
    this.filteredItems = this.allItems;
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
    this.ensureSelectedVisible();
  }

  private filterItems(query: string): void {
    const normalized = query.trim().toLowerCase();
    this.filteredItems = normalized
      ? this.allItems.filter((item) =>
          item.name.toLowerCase().includes(normalized) || item.provider.includes(normalized))
      : this.allItems;
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
    this.viewportStart = 0;
    this.ensureSelectedVisible();
  }

  private viewportSize(): number {
    // Leave room for the frame, search input, hints, and expanded details for
    // the selected provider. Keeping the provider list bounded avoids pushing
    // the custom UI beyond short terminal viewports.
    return Math.max(1, Math.min(8, this.tui.terminal.rows - 14));
  }

  private ensureSelectedVisible(): void {
    const size = this.viewportSize();
    if (this.selectedIndex < this.viewportStart) this.viewportStart = this.selectedIndex;
    if (this.selectedIndex >= this.viewportStart + size) {
      this.viewportStart = this.selectedIndex - size + 1;
    }
    this.viewportStart = Math.max(0, Math.min(
      this.viewportStart,
      Math.max(0, this.filteredItems.length - size),
    ));
  }

  private moveSelection(delta: number): void {
    if (this.filteredItems.length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(this.filteredItems.length - 1, this.selectedIndex + delta));
    this.ensureSelectedVisible();
    this.refresh();
  }

  private renderBar(percent: number, width = 16): string {
    const value = clampPercent(percent);
    const filled = Math.round((value / 100) * width);
    return this.theme.fg(colorForPercent(value), "█".repeat(filled)) +
      this.theme.fg("dim", "░".repeat(width - filled));
  }

  private renderItem(item: SubscriptionItem, selected: boolean): void {
    const theme = this.theme;
    const pointer = selected ? theme.fg("accent", "→ ") : "  ";
    const activeBadge = item.isActive ? theme.fg("success", " ✓") : "";
    const name = selected ? theme.fg("accent", theme.bold(item.name)) : item.name;
    this.listContainer.addChild(new Text(`${pointer}${name}${activeBadge}`, 0, 0));
    if (!selected) return;

    const indent = "    ";
    if (item.data.error) {
      this.listContainer.addChild(new Text(indent + theme.fg("error", item.data.error), 0, 0));
    } else {
      const session = clampPercent(item.data.session);
      const weekly = clampPercent(item.data.weekly);
      const sessionReset = item.data.sessionResetsIn
        ? theme.fg("dim", `  resets in ${item.data.sessionResetsIn}`)
        : "";
      const weeklyReset = item.data.weeklyResetsIn
        ? theme.fg("dim", `  resets in ${item.data.weeklyResetsIn}`)
        : "";
      const sessionLabel = (item.data.sessionLabel ?? "Session").slice(0, 9).padEnd(10);
      const weeklyLabel = (item.data.weeklyLabel ?? "Weekly").slice(0, 9).padEnd(10);
      const monthlyReset = item.data.monthlyResetsIn
        ? theme.fg("dim", `  resets in ${item.data.monthlyResetsIn}`)
        : "";
      const monthlyLabel = (item.data.monthlyLabel ?? "Monthly").slice(0, 9).padEnd(10);

      if (!item.data.quotaHidden) {
        if (!item.data.sessionHidden) {
          this.listContainer.addChild(new Text(
            indent + theme.fg("muted", sessionLabel) + this.renderBar(session) + " " +
              theme.fg(colorForPercent(session), formatPercent(item.data.session).padStart(4)) +
              (item.data.sessionQuota ? theme.fg("muted", `  ${formatQuota(item.data.sessionQuota)}`) : "") +
              sessionReset,
            0,
            0,
          ));
        }
        if (!item.data.weeklyHidden) {
          this.listContainer.addChild(new Text(
            indent + theme.fg("muted", weeklyLabel) + this.renderBar(weekly) + " " +
              theme.fg(colorForPercent(weekly), formatPercent(item.data.weekly).padStart(4)) +
              (item.data.weeklyQuota ? theme.fg("muted", `  ${formatQuota(item.data.weeklyQuota)}`) : "") +
              weeklyReset,
            0,
            0,
          ));
        }
        if (item.data.monthly !== undefined) {
          this.listContainer.addChild(new Text(
            indent + theme.fg("muted", monthlyLabel) + this.renderBar(clampPercent(item.data.monthly)) + " " +
              theme.fg(colorForPercent(clampPercent(item.data.monthly)), formatPercent(item.data.monthly).padStart(4)) +
              monthlyReset,
            0,
            0,
          ));
        }
      }
      if (item.data.accountBalance) {
        this.listContainer.addChild(new Text(
          indent + theme.fg("muted", formatAccountBalance(item.data.accountBalance)),
          0,
          0,
        ));
      }
      for (const balance of item.data.accountBalanceDetails ?? []) {
        this.listContainer.addChild(new Text(
          indent + theme.fg("dim", formatAccountBalance(balance)),
          0,
          0,
        ));
      }
      if (item.data.accountUsage) {
        this.listContainer.addChild(new Text(
          indent + theme.fg("muted", formatAccountBalance(item.data.accountUsage)),
          0,
          0,
        ));
      }
      if (item.data.accountSpend) {
        this.listContainer.addChild(new Text(
          indent + theme.fg("muted", formatAccountSpend(item.data.accountSpend)),
          0,
          0,
        ));
      }
      if (item.data.notice) {
        this.listContainer.addChild(new Text(indent + theme.fg("muted", item.data.notice), 0, 0));
      }

      if (typeof item.data.extraSpend === "number" && typeof item.data.extraLimit === "number") {
        this.listContainer.addChild(new Text(
          indent + theme.fg("muted", "Extra    ") +
            theme.fg("dim", `$${item.data.extraSpend.toFixed(2)} / $${item.data.extraLimit}`),
          0,
          0,
        ));
      }
      if (item.data.warning) {
        this.listContainer.addChild(new Text(indent + theme.fg("warning", `⚠ ${item.data.warning}`), 0, 0));
      }
    }
    this.listContainer.addChild(new Spacer(1));
  }

  private updateList(): void {
    this.listContainer.clear();
    if (this.loading) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", "  Loading…"), 0, 0));
      return;
    }
    if (this.filteredItems.length === 0) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching configured providers"), 0, 0));
      return;
    }
    this.ensureSelectedVisible();
    const size = this.viewportSize();
    const end = Math.min(this.filteredItems.length, this.viewportStart + size);
    if (this.viewportStart > 0) {
      this.listContainer.addChild(new Text(this.theme.fg("dim", `  ↑ ${this.viewportStart} more`), 0, 0));
    }
    for (let index = this.viewportStart; index < end; index += 1) {
      this.renderItem(this.filteredItems[index]!, index === this.selectedIndex);
    }
    if (end < this.filteredItems.length) {
      this.listContainer.addChild(new Text(
        this.theme.fg("dim", `  ↓ ${this.filteredItems.length - end} more`),
        0,
        0,
      ));
    }
  }

  private refresh(): void {
    this.updateList();
    this.tui.requestRender();
  }

  handleInput(keyData: string): void {
    if (this.keybindings.matches(keyData, "tui.select.up")) {
      if (this.filteredItems.length > 0) {
        this.selectedIndex = this.selectedIndex === 0
          ? this.filteredItems.length - 1
          : this.selectedIndex - 1;
        this.ensureSelectedVisible();
        this.refresh();
      }
      return;
    }
    if (this.keybindings.matches(keyData, "tui.select.down")) {
      if (this.filteredItems.length > 0) {
        this.selectedIndex = this.selectedIndex === this.filteredItems.length - 1
          ? 0
          : this.selectedIndex + 1;
        this.ensureSelectedVisible();
        this.refresh();
      }
      return;
    }
    if (this.keybindings.matches(keyData, "tui.select.pageUp")) {
      this.moveSelection(-this.viewportSize());
      return;
    }
    if (this.keybindings.matches(keyData, "tui.select.pageDown")) {
      this.moveSelection(this.viewportSize());
      return;
    }
    if (
      this.keybindings.matches(keyData, "tui.select.cancel") ||
      this.keybindings.matches(keyData, "tui.select.confirm")
    ) {
      this.onCancelCallback();
      return;
    }

    this.searchInput.handleInput(keyData);
    this.filterItems(this.searchInput.getValue());
    this.refresh();
  }

  override invalidate(): void {
    super.invalidate();
    this.updateHint();
    this.updateList();
  }

  dispose(): void {
    this.disposed = true;
    this.requestController.abort();
  }
}
