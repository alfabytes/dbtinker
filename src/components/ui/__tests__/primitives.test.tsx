import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

afterEach(cleanup);

describe("shadcn/ui primitives", () => {
  it("associates Label with Input and Textarea and renders Button variants", () => {
    const onClick = vi.fn();
    render(
      <div>
        <Label htmlFor="host-input">Host</Label>
        <Input id="host-input" className="custom-input" defaultValue="localhost" />
        <Label htmlFor="notes-input">Notes</Label>
        <Textarea id="notes-input" defaultValue="hello" />
        <Button variant="destructive" size="sm" onClick={onClick}>
          Remove
        </Button>
        <Button variant="outline" disabled>
          Disabled
        </Button>
      </div>,
    );

    const host = screen.getByLabelText("Host") as HTMLInputElement;
    expect(host.value).toBe("localhost");
    expect(host.className).toContain("custom-input");
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe(
      "hello",
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(
      (screen.getByRole("button", { name: "Disabled" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("disables OS auto-capitalization, autocorrect, autocomplete, and spellcheck by default while allowing overrides", () => {
    render(
      <div>
        <Label htmlFor="db-name">Database name</Label>
        <Input id="db-name" />
        <Label htmlFor="cell-notes">Cell notes</Label>
        <Textarea id="cell-notes" />
        <Label htmlFor="prose-input">Prose input</Label>
        <Input
          id="prose-input"
          autoCapitalize="sentences"
          autoCorrect="on"
          autoComplete="on"
          spellCheck={true}
        />
        <Label htmlFor="prose-area">Prose area</Label>
        <Textarea
          id="prose-area"
          autoCapitalize="sentences"
          autoCorrect="on"
          autoComplete="on"
          spellCheck={true}
        />
      </div>,
    );

    const dbName = screen.getByLabelText("Database name");
    expect(dbName.getAttribute("autocapitalize")).toBe("none");
    expect(dbName.getAttribute("autocorrect")).toBe("off");
    expect(dbName.getAttribute("autocomplete")).toBe("off");
    expect(dbName.getAttribute("spellcheck")).toBe("false");

    const cellNotes = screen.getByLabelText("Cell notes");
    expect(cellNotes.getAttribute("autocapitalize")).toBe("none");
    expect(cellNotes.getAttribute("autocorrect")).toBe("off");
    expect(cellNotes.getAttribute("autocomplete")).toBe("off");
    expect(cellNotes.getAttribute("spellcheck")).toBe("false");

    const proseInput = screen.getByLabelText("Prose input");
    expect(proseInput.getAttribute("autocapitalize")).toBe("sentences");
    expect(proseInput.getAttribute("autocorrect")).toBe("on");
    expect(proseInput.getAttribute("autocomplete")).toBe("on");
    expect(proseInput.getAttribute("spellcheck")).toBe("true");

    const proseArea = screen.getByLabelText("Prose area");
    expect(proseArea.getAttribute("autocapitalize")).toBe("sentences");
    expect(proseArea.getAttribute("autocorrect")).toBe("on");
    expect(proseArea.getAttribute("autocomplete")).toBe("on");
    expect(proseArea.getAttribute("spellcheck")).toBe("true");
  });

  it("opens Radix Select via Label, selects an option, and respects disabled", () => {
    const onChange = vi.fn();
    function Demo({ disabled = false }: { disabled?: boolean }) {
      const [value, setValue] = useState("postgres");
      return (
        <div>
          <Label htmlFor="engine-select">Engine</Label>
          <Select
            value={value}
            disabled={disabled}
            onValueChange={(next) => {
              setValue(next);
              onChange(next);
            }}
          >
            <SelectTrigger id="engine-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="postgres">PostgreSQL</SelectItem>
              <SelectItem value="mysql">MySQL / MariaDB</SelectItem>
              <SelectItem value="sqlite">SQLite</SelectItem>
            </SelectContent>
          </Select>
        </div>
      );
    }

    const { rerender } = render(<Demo />);
    const trigger = screen.getByLabelText("Engine");
    expect(trigger.textContent).toContain("PostgreSQL");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "SQLite" }));
    expect(onChange).toHaveBeenCalledWith("sqlite");
    expect(trigger.textContent).toContain("SQLite");

    rerender(<Demo disabled />);
    expect((screen.getByLabelText("Engine") as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("toggles Radix Checkbox via click and associated Label", () => {
    function Demo() {
      const [checked, setChecked] = useState(false);
      return (
        <div>
          <Checkbox
            id="ro-check"
            checked={checked}
            onCheckedChange={(next) => setChecked(next === true)}
          />
          <Label htmlFor="ro-check">Read-only</Label>
        </div>
      );
    }

    render(<Demo />);
    const box = screen.getByLabelText("Read-only");
    expect(box.getAttribute("data-state")).toBe("unchecked");
    fireEvent.click(box);
    expect(box.getAttribute("data-state")).toBe("checked");
    fireEvent.click(screen.getByText("Read-only"));
    expect(box.getAttribute("data-state")).toBe("unchecked");
  });

  it("hides portaled Dialog overlay and content and blocks Escape when hidden={true}", () => {
    const onEscape = vi.fn();
    render(
      <Dialog open>
        <DialogContent
          hidden={true}
          onEscapeKeyDown={(event) => {
            onEscape(event);
          }}
        >
          <DialogHeader>
            <DialogTitle>Hidden dialog</DialogTitle>
          </DialogHeader>
          <p>Form body</p>
        </DialogContent>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog", { hidden: true });
    expect(dialog.hasAttribute("hidden")).toBe(true);
    const overlay = document.querySelector("[data-slot='dialog-overlay']");
    expect(overlay?.hasAttribute("hidden")).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("invokes onOverlayClick when clicking the backdrop of a visible Dialog and ignores hidden Dialogs", () => {
    const onOverlayClick = vi.fn();
    const { rerender } = render(
      <Dialog open>
        <DialogContent onOverlayClick={onOverlayClick}>
          <DialogHeader>
            <DialogTitle>Visible dialog</DialogTitle>
          </DialogHeader>
          <p>Inner body</p>
        </DialogContent>
      </Dialog>,
    );

    fireEvent.click(screen.getByText("Inner body"));
    expect(onOverlayClick).not.toHaveBeenCalled();

    const overlay = document.querySelector(
      "[data-slot='dialog-overlay']",
    ) as HTMLElement;
    fireEvent.click(overlay);
    expect(onOverlayClick).toHaveBeenCalledOnce();

    rerender(
      <Dialog open>
        <DialogContent hidden={true} onOverlayClick={onOverlayClick}>
          <DialogHeader>
            <DialogTitle>Hidden dialog</DialogTitle>
          </DialogHeader>
          <p>Inner body</p>
        </DialogContent>
      </Dialog>,
    );
    fireEvent.click(overlay);
    expect(onOverlayClick).toHaveBeenCalledOnce();
  });
});
