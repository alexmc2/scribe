// shadcn/ui · Base Nova, styled in css/controls.css. See LICENSE.md.
import { Progress as ProgressPrimitive } from '@base-ui/react/progress';

export function Progress({
  children,
  value,
  ...props
}: ProgressPrimitive.Root.Props) {
  return (
    <ProgressPrimitive.Root value={value} data-slot="progress" {...props}>
      {children}
      <ProgressPrimitive.Track data-slot="progress-track">
        <ProgressPrimitive.Indicator data-slot="progress-indicator" />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  );
}
