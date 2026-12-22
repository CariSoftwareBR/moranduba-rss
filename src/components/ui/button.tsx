import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

export const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-control text-sm font-medium transition-[color,background-color,border-color,opacity,box-shadow,scale] duration-200 ease-[var(--motion-out)] active:scale-[0.96] active:duration-75 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground sheen-primary shadow-primary hover:opacity-90",
        outline: "border border-border bg-surface text-foreground sheen shadow-control hover:bg-accent active:shadow-well dark:border-white/15 dark:hover:border-white/35",
        ghost: "bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
        destructive: "bg-destructive text-white sheen-primary shadow-control hover:opacity-90",
      },
      size: {
        sm: "h-7 px-2.5 text-xs",
        // Mesma altura dos campos (h-9).
        md: "h-9 px-4",
        lg: "h-10 px-5",
        // Ícones pequenos precisam de um aperto maior para o clique ser percebido.
        icon: "size-9 active:scale-[0.88]",
        "icon-sm": "size-7 active:scale-[0.88]",
      },
    },
    defaultVariants: { variant: "outline", size: "md" },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return <Comp className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
