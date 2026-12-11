import { Button } from '../shared/ui/Button';
import { SegmentedControl } from '../shared/ui/SegmentedControl';
import { AppearancePreview } from './AppearancePreview';
import { SettingRow } from './SettingRow';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { SliderField } from './SliderField';
import { AutoIcon, MoonIcon, SunIcon } from './themeIcons';
import { DEFAULT_SETTINGS, type Settings } from './store';
import { ACCENTS, type AccentKey, type ThemeMode } from './theme';

interface AppearanceTabProps {
  settings: Settings;
  onChange: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
}

const themeModeOptions = [
  { value: 'auto' as ThemeMode, label: 'System', icon: <AutoIcon /> },
  { value: 'light' as ThemeMode, label: 'Light', icon: <SunIcon /> },
  { value: 'dark' as ThemeMode, label: 'Dark', icon: <MoonIcon /> },
];

export const AppearanceTab = ({ settings, onChange }: AppearanceTabProps) => {
  const accentKeys = Object.keys(ACCENTS) as AccentKey[];
  const accent = ACCENTS[settings.themeAccent];
  // Stored as pane opacity; the slider shows the inverse so that dragging
  // right means "more see-through", as the label says.
  const translucency = Math.round((1 - settings.themePaneOpacity) * 100);

  return (
    <SettingsTab>
      <SettingsSection label="Preview" divided={false}>
        <AppearancePreview />
      </SettingsSection>

      <SettingsSection label="Theme">
        <SettingRow
          title="Mode"
          description="Dark, light, or follow the system."
          control={
            <SegmentedControl
              size="sm"
              ariaLabel="Theme mode"
              options={themeModeOptions}
              value={settings.themeMode}
              onChange={(v) => onChange('themeMode', v)}
            />
          }
        />
        <SettingRow
          title="Reset"
          description="Restore Appearance defaults."
          control={
            <Button
              size="sm"
              variant="solid"
              onClick={() => {
                onChange('themeMode', DEFAULT_SETTINGS.themeMode);
                onChange('themeBlur', DEFAULT_SETTINGS.themeBlur);
                onChange('themePaneOpacity', DEFAULT_SETTINGS.themePaneOpacity);
                onChange('themeAccent', DEFAULT_SETTINGS.themeAccent);
              }}
            >
              Reset
            </Button>
          }
        />
      </SettingsSection>

      <SettingsSection label="Accent" divided={false}>
        <div className="flex items-center gap-3 flex-wrap p-1" role="radiogroup" aria-label="Accent">
          {accentKeys.map((key) => {
            const swatch = ACCENTS[key];
            const isSelected = settings.themeAccent === key;
            return (
              <Button
                key={key}
                role="radio"
                aria-checked={isSelected}
                onClick={() => onChange('themeAccent', key)}
                title={`Accent ${swatch.label}`}
                aria-label={`Accent ${swatch.label}`}
                className="!w-10 !h-10 !p-0 !rounded-full !border-0 transition-transform motion-reduce:transition-none"
                style={{
                  background: swatch.hex,
                  outline: isSelected
                    ? `2px solid ${swatch.hex}`
                    : '1px solid var(--hairline-strong)',
                  outlineOffset: isSelected ? 2 : 0,
                  transform: isSelected ? 'scale(1.05)' : 'scale(1)',
                  boxShadow: isSelected
                    ? '0 0 0 1.5px var(--bg-pane)'
                    : undefined,
                }}
              />
            );
          })}
        </div>
        <div className="mt-3 t-tertiary text-meta">
          {accent.label} · <span className="font-mono">{accent.hex}</span>
        </div>
      </SettingsSection>

      <SettingsSection label="Surface">
        <SliderField
          label="Translucency"
          description="How much of the desktop shows through. 0 % is solid."
          value={translucency}
          min={0}
          max={100}
          step={2}
          onChange={(v) =>
            onChange('themePaneOpacity', Math.max(0, Math.min(1, 1 - v / 100)))
          }
          display={`${translucency} %`}
        />
        <SliderField
          label="Blur"
          description="How strongly the desktop behind the popup is blurred."
          value={settings.themeBlur}
          min={0}
          max={60}
          step={1}
          onChange={(v) => onChange('themeBlur', Math.max(0, Math.min(60, v)))}
          display={`${settings.themeBlur} px`}
        />
      </SettingsSection>
    </SettingsTab>
  );
};
