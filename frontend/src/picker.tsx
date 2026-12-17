// Devices come and go. Refresh this list on open, keeping a saved device
// visible even when it's currently unplugged.
import { Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CircleOff, Headphones, Mic, Monitor, Volume2 } from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
} from './components/ui/select.js';
import type { InputOption } from './types.js';

const icons = {
  microphone: Mic,
  speaker: Volume2,
  display: Monitor,
  headset: Headphones,
  off: CircleOff,
};

export class Picker {
  options: InputOption[] = [];
  private value: string | null = null;
  private readonly root: Root;

  constructor(
    private readonly host: HTMLElement,
    private readonly onChoose: (value: string) => void,
    private readonly onOpen: () => void,
  ) {
    this.root = createRoot(host);
    this.render();
  }

  setOptions(options: InputOption[]): void {
    this.options = options;
    this.render();
  }

  setValue(value: string): void {
    this.value = value;
    this.render();
  }

  private icon({ icon }: InputOption) {
    const Icon =
      icon === 'default'
        ? this.host.dataset.role === 'microphone'
          ? Mic
          : Volume2
        : icons[icon];
    return <Icon size={17} aria-hidden="true" />;
  }

  private render(): void {
    const { value } = this;
    const labelId = this.host.dataset.labelledBy ?? '';
    const valueId = this.host.id + '-value';
    const options = [...this.options];
    if (value && options.length && !options.some((o) => o.value === value)) {
      options.push({
        value,
        label: value.split('.').pop() ?? value,
        detail: 'Not connected',
        icon: 'off',
      });
    }
    const selected = options.find((o) => o.value === value);
    this.root.render(
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== null && next !== value) this.onChoose(next);
        }}
        onOpenChange={(open) => {
          if (open) this.onOpen();
        }}
      >
        <SelectTrigger
          className="picker-button"
          aria-labelledby={labelId + ' ' + valueId}
          aria-description={selected?.detail}
        >
          <span className="picker-icon">{selected && this.icon(selected)}</span>
          <span className="picker-text">
            <span className="picker-role" aria-hidden="true">
              {document.getElementById(labelId)?.textContent}
            </span>
            <span
              className={
                selected?.warning ? 'picker-value warning' : 'picker-value'
              }
              id={valueId}
            >
              {selected?.label ?? 'Loading…'}
            </span>
          </span>
        </SelectTrigger>
        <SelectContent aria-labelledby={labelId}>
          {options.map((option, index) => (
            <Fragment key={option.value}>
              {option.value === 'off' && index > 0 && <SelectSeparator />}
              <SelectItem value={option.value} label={option.label}>
                {this.icon(option)}
                <span className="option-text">
                  <span className="option-label">{option.label}</span>
                  {option.detail && (
                    <span
                      className={
                        option.warning
                          ? 'option-detail warning'
                          : 'option-detail'
                      }
                    >
                      {option.detail}
                    </span>
                  )}
                </span>
              </SelectItem>
            </Fragment>
          ))}
        </SelectContent>
      </Select>,
    );
  }
}
