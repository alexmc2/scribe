// shadcn/ui · Base Nova single-value slider. See LICENSE.md.
import { Slider as SliderPrimitive } from '@base-ui/react/slider';

export function Slider({
  label,
  value,
  min = 0,
  max = 100,
  valueText,
  ...props
}: SliderPrimitive.Root.Props<number> & { label: string; valueText?: string }) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      value={value}
      min={min}
      max={max}
      thumbAlignment="edge"
      {...props}
    >
      <SliderPrimitive.Control data-slot="slider-control">
        <SliderPrimitive.Track data-slot="slider-track">
          <SliderPrimitive.Indicator data-slot="slider-range" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          getAriaLabel={() => label}
          aria-valuetext={valueText}
        />
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}
