import "./modal.css";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { Button } from "./ui";

/** The fields a person types into; a typed draft in them is what Escape would throw away. */
const TYPED_FIELDS = "textarea, input:not([type=checkbox]):not([type=radio]):not([type=hidden])";

/**
 * A real modal dialog: keyboard stays inside and Escape closes it. The first field or button in `children`, or the one with data-autofocus, gets focus.
 * With `onSubmit` the body is a form, so Enter submits it.
 * Escape closes it at once (close() gives the focus back) and calls onClose in the same event: the browser's own "close" event comes a task
 * later, and a page that is already usable again must not see the dialog vanish after a click that reopened it.
 * With `askBeforeDiscard` (long forms), Escape after typing asks "Discard what you typed?" first; its own buttons still close at once.
 */
export function Modal({
    title,
    titleId,
    onClose,
    children,
    wide,
    foot,
    icon: Icon,
    onSubmit,
    className,
    testId,
    dialogRef,
    askBeforeDiscard,
}: {
    title: string;
    titleId: string;
    onClose: () => void;
    children: ReactNode;
    wide?: boolean;
    foot?: ReactNode;
    icon?: LucideIcon;
    onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
    /** Extra class for a dialog's own width or inner rules. */
    className?: string;
    testId?: string;
    dialogRef?: RefObject<HTMLDialogElement>;
    /** A long form: Escape with typed text in it asks before the text is lost. */
    askBeforeDiscard?: boolean;
}) {
    const own = useRef<HTMLDialogElement>(null);
    const ref = dialogRef ?? own;
    const typed = useRef(false);
    const [asking, setAsking] = useState(false);
    const ask = useRef<HTMLDialogElement>(null);
    const close = () => {
        ref.current?.close();
        onClose();
    };
    // Typed and not all cleared again; a prefilled edit form untouched closes as before.
    const unsaved = () => typed.current && Array.from(ref.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TYPED_FIELDS) ?? []).some((f) => f.value.trim() !== "");
    useEffect(() => {
        const d = ref.current;
        if (d && !d.open) d.showModal();
        const target = d?.querySelector<HTMLElement>("[data-autofocus]") ?? d?.querySelector<HTMLElement>("input, select, textarea, button");
        target?.focus();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const heading = (
        <h2 className="t-section" id={titleId}>
            {title}
        </h2>
    );
    const inner = (
        <>
            {Icon ? (
                <div className="row">
                    <Icon size={18} aria-hidden />
                    {heading}
                </div>
            ) : (
                heading
            )}
            {children}
            {foot && <div className="foot">{foot}</div>}
        </>
    );
    return (
        <>
            <dialog
                ref={ref}
                className={`dialog${wide ? " is-wide" : ""}${className ? ` ${className}` : ""}`}
                aria-labelledby={titleId}
                onClose={onClose}
                onCancel={(e) => {
                    e.preventDefault();
                    if (askBeforeDiscard && unsaved()) return setAsking(true);
                    close();
                }}
                onInput={(e) => {
                    if ((e.target as Element).matches?.(TYPED_FIELDS)) typed.current = true;
                }}
                data-testid={testId}
            >
                {onSubmit ? (
                    <form className="inner" onSubmit={onSubmit} noValidate>
                        {inner}
                    </form>
                ) : (
                    <div className="inner">{inner}</div>
                )}
            </dialog>
            {/* A sibling, not a child: a nested dialog's close and cancel events would reach this dialog's handlers through React. */}
            {asking && (
                <Modal
                    title="Discard what you typed?"
                    titleId={`${titleId}-discard`}
                    dialogRef={ask}
                    onClose={() => setAsking(false)}
                    foot={
                        <>
                            <Button type="button" data-autofocus onClick={() => ask.current?.close()}>
                                Keep editing
                            </Button>
                            <Button
                                type="button"
                                variant="danger"
                                onClick={() => {
                                    ask.current?.close();
                                    close();
                                }}
                            >
                                Discard
                            </Button>
                        </>
                    }
                >
                    <p className="t-secondary">What you typed is not saved. If you close the form now, it is lost.</p>
                </Modal>
            )}
        </>
    );
}
