import { Bell, CheckCheck } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import { relativeTime } from "../lib/format";
import { go } from "../lib/router";
import { Button } from "./ui";
import "./notification-bell.css";

interface Notice {
    id: string;
    kind: string;
    title: string;
    body: string | null;
    href: string | null;
    projectId: string | null;
    readAt: string | null;
    createdAt: string;
}
interface NoticeList {
    items: Notice[];
    unread: number;
}

const POLL_MS = 60_000;

/** The bell in the top bar: the person's notifications, looked at every minute while the tab is showing. */
export function NotificationBell() {
    const [data, setData] = useState<NoticeList>({ items: [], unread: 0 });
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const panelId = useId();

    const load = useCallback(async () => {
        try {
            setData(await api<NoticeList>("/notifications?limit=20"));
        } catch {
            // A failed look keeps what is on screen; the next one tries again.
        }
    }, []);

    useEffect(() => {
        let timer: number | undefined;
        const tick = () => {
            clearTimeout(timer);
            if (document.hidden) return;
            void load();
            timer = window.setTimeout(tick, POLL_MS);
        };
        const onVisible = () => (document.hidden ? clearTimeout(timer) : tick());
        tick();
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [load]);

    const close = useCallback((refocus: boolean) => {
        setOpen(false);
        if (refocus) ref.current?.querySelector<HTMLElement>("button")?.focus();
    }, []);
    useEffect(() => {
        if (!open) return;
        ref.current?.querySelector<HTMLElement>(".notif-pop")?.focus();
        const away = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close(false);
        const esc = (e: KeyboardEvent) => e.key === "Escape" && close(true);
        document.addEventListener("mousedown", away);
        document.addEventListener("keydown", esc);
        return () => {
            document.removeEventListener("mousedown", away);
            document.removeEventListener("keydown", esc);
        };
    }, [open, close]);

    const markRead = async (body: { ids: string[] } | { all: true }) => {
        const at = new Date().toISOString();
        setData((d) => ({ items: d.items.map((n) => ("all" in body || body.ids.includes(n.id) ? { ...n, readAt: n.readAt ?? at } : n)), unread: d.unread }));
        try {
            const { unread } = await api<{ unread: number }>("/notifications/read", { method: "POST", body });
            setData((d) => ({ ...d, unread }));
        } catch {
            void load();
        }
    };

    const choose = (n: Notice) => {
        if (!n.readAt) void markRead({ ids: [n.id] });
        close(false);
        if (n.href) go(n.href);
    };

    const label = data.unread ? `Notifications, ${data.unread} unread` : "Notifications";
    return (
        <div className="notif" ref={ref}>
            <Button variant="ghost" size="sm" iconOnly icon={Bell} aria-label={label} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => (open ? close(false) : setOpen(true))}>
                {data.unread > 0 && (
                    <span className="notif-count" aria-hidden>
                        {data.unread > 99 ? "99+" : data.unread}
                    </span>
                )}
            </Button>
            {open && (
                <div className="notif-pop" id={panelId} role="dialog" aria-label="Notifications" tabIndex={-1}>
                    <div className="notif-head">
                        <h2 className="notif-title">Notifications</h2>
                        {data.unread > 0 && (
                            <Button variant="ghost" size="sm" icon={CheckCheck} onClick={() => void markRead({ all: true })}>
                                Mark all read
                            </Button>
                        )}
                    </div>
                    {data.items.length === 0 ? (
                        <p className="notif-empty">No notifications yet.</p>
                    ) : (
                        <ul className="notif-list">
                            {data.items.map((n) => (
                                <li key={n.id}>
                                    <button type="button" className={`notif-item${n.readAt ? "" : " unread"}`} onClick={() => choose(n)}>
                                        <span className="notif-item-title">
                                            {!n.readAt && <span className="sr-only">Unread: </span>}
                                            {n.title}
                                        </span>
                                        {n.body && <span className="notif-item-body">{n.body}</span>}
                                        <span className="notif-item-time">{relativeTime(n.createdAt)}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}
