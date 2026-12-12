import type { ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export function Modal({
  title,
  children,
  onCancel,
  className = "",
  hidden = false,
  flushBody = false,
  hideTitle = false,
}: {
  title: string;
  children: ReactNode;
  onCancel: () => void;
  className?: string;
  hidden?: boolean;
  flushBody?: boolean;
  hideTitle?: boolean;
}) {
  return (
    <Dialog open modal>
      <DialogContent
        hidden={hidden}
        className={cn("modal", className)}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          if (!hidden) onCancel();
        }}
        onOverlayClick={() => {
          if (!hidden) onCancel();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
      >
        <DialogHeader className={hideTitle ? "sr-only" : undefined}>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div
          className={cn(
            "min-h-0 flex-1",
            flushBody
              ? "flex flex-col overflow-hidden"
              : "overflow-y-auto px-5 py-4",
          )}
        >
          {children}
        </div>
      </DialogContent>
    </Dialog>
  );
}
