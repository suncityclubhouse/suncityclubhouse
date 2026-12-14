import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  format,
  startOfMonth,
  endOfMonth,
  eachDayOfInterval,
  isToday,
  addMonths,
  subMonths,
  parse,
  isValid,
} from "date-fns";
import { cn } from "@/lib/utils/formatters";
import { BlockDatesModal } from "@/components/admin/BlockDatesModal";
import { BlockedDatesList, type BlockedDateItem } from "@/components/admin/BlockedDatesList";
import { getBlockedDates } from "@/actions/facilities";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Calendar | Admin" };

interface CalendarBookingRow {
  id: string;
  booking_ref: string;
  booking_date: string;
  end_date: string | null;
  status: string;
  customer_name: string;
  facilities: { name: string } | { name: string }[] | null;
}

function getFacilityName(
  fac: { name: string } | { name: string }[] | null | undefined
): string | null {
  if (!fac) return null;
  return Array.isArray(fac) ? fac[0]?.name ?? null : fac.name ?? null;
}

interface CalendarPageProps {
  searchParams: Promise<{ month?: string }>;
}

async function CalendarContent({ monthParam }: { monthParam?: string }) {
  const serverClient = await createClient();
  const { data: { user } } = await serverClient.auth.getUser();
  if (!user) return null;

  const db = createAdminClient();

  const parsedMonth = monthParam ? parse(monthParam, "yyyy-MM", new Date()) : null;
  const activeDate = parsedMonth && isValid(parsedMonth) ? parsedMonth : new Date();

  const monthStart = startOfMonth(activeDate);
  const monthEnd = endOfMonth(activeDate);
  const monthStartStr = format(monthStart, "yyyy-MM-dd");
  const monthEndStr = format(monthEnd, "yyyy-MM-dd");

  const prevMonthParam = format(subMonths(monthStart, 1), "yyyy-MM");
  const nextMonthParam = format(addMonths(monthStart, 1), "yyyy-MM");
  const currentMonthParam = format(new Date(), "yyyy-MM");

  const [{ data: bookings }, rawBlockedDates, { data: facilities }] = await Promise.all([
    db
      .from("bookings")
      .select("id, booking_ref, booking_date, end_date, status, customer_name, facilities(name)")
      .not("status", "in", '("expired","cancelled","rejected")')
      .lte("booking_date", monthEndStr)
      .or(`end_date.gte.${monthStartStr},and(end_date.is.null,booking_date.gte.${monthStartStr})`)
      .order("booking_date"),
    getBlockedDates(),
    db
      .from("facilities")
      .select("id, name")
      .eq("status", "active")
      .order("name"),
  ]);

  const allBlockedDates = rawBlockedDates as BlockedDateItem[];
  const bookingRows = (bookings ?? []) as CalendarBookingRow[];

  const monthBlockedDates = allBlockedDates.filter(
    (bd) => bd.start_date <= monthEndStr && bd.end_date >= monthStartStr
  );

  const days = eachDayOfInterval({ start: monthStart, end: monthEnd });
  // Pad to start on Monday
  const startPad = (monthStart.getDay() + 6) % 7;

  const getBookingsForDay = (date: Date) => {
    const dStr = format(date, "yyyy-MM-dd");
    return bookingRows.filter((b) => {
      const bEnd = b.end_date || b.booking_date;
      return b.booking_date <= dStr && bEnd >= dStr;
    });
  };

  const getBlockedDatesForDay = (date: Date) => {
    const dStr = format(date, "yyyy-MM-dd");
    return monthBlockedDates.filter(
      (bd) => bd.start_date <= dStr && bd.end_date >= dStr
    );
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-stone-200 rounded-xl p-6">
        {/* Month header & Actions */}
        <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
          <div className="flex items-center gap-1.5">
            <Link
              href={`/dashboard/calendar?month=${prevMonthParam}`}
              className="inline-flex items-center justify-center h-9 w-9 rounded-md border border-stone-200 bg-white text-stone-600 hover:bg-stone-50 transition-colors"
              aria-label="Previous month"
            >
              <ChevronLeft className="w-4 h-4" />
            </Link>
            <Link
              href={`/dashboard/calendar?month=${currentMonthParam}`}
              className="inline-flex items-center justify-center h-9 px-3 rounded-md border border-stone-200 bg-white text-xs font-medium text-stone-700 hover:bg-stone-50 transition-colors"
            >
              Today
            </Link>
            <Link
              href={`/dashboard/calendar?month=${nextMonthParam}`}
              className="inline-flex items-center justify-center h-9 w-9 rounded-md border border-stone-200 bg-white text-stone-600 hover:bg-stone-50 transition-colors"
              aria-label="Next month"
            >
              <ChevronRight className="w-4 h-4" />
            </Link>
          </div>

          <div className="text-center">
            <h2 className="font-serif text-xl font-semibold text-stone-900">
              {format(monthStart, "MMMM yyyy")}
            </h2>
            <p className="text-sm text-stone-400 mt-0.5">All bookings &amp; blocked dates</p>
          </div>

          <div className="flex justify-end">
            <BlockDatesModal facilities={facilities ?? []} adminId={user.id} />
          </div>
        </div>

        {/* Day-of-week headers */}
        <div className="grid grid-cols-7 mb-2">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <div key={d} className="text-center text-xs font-semibold text-stone-400 py-1">{d}</div>
          ))}
        </div>

        {/* Calendar grid */}
        <div className="grid grid-cols-7 gap-px bg-stone-100 border border-stone-100 rounded-lg overflow-hidden">
          {/* Empty pads */}
          {Array.from({ length: startPad }).map((_, i) => (
            <div key={`pad-${i}`} className="bg-stone-50 min-h-[80px]" />
          ))}

          {days.map((day) => {
            const dayBookings = getBookingsForDay(day);
            const dayBlocked = getBlockedDatesForDay(day);
            const today_ = isToday(day);

            return (
              <div
                key={day.toISOString()}
                className={cn(
                  "bg-white min-h-[80px] p-1.5",
                  today_ && "bg-amber-50"
                )}
              >
                <div className={cn(
                  "text-xs font-medium mb-1 w-6 h-6 flex items-center justify-center rounded-full",
                  today_
                    ? "bg-blue-600 text-white"
                    : "text-stone-500"
                )}>
                  {format(day, "d")}
                </div>
                <div className="space-y-0.5">
                  {dayBlocked.map((bd) => (
                    <div
                      key={bd.id}
                      className="block text-[11px] px-1.5 py-0.5 rounded truncate leading-tight bg-red-100 text-red-800"
                      title={`Blocked: ${bd.reason} (${bd.facility?.name ?? bd.facilities?.name ?? "All Facilities"})`}
                    >
                      🔴 {bd.facility?.name ?? bd.facilities?.name ?? "All"} - {bd.reason}
                    </div>
                  ))}
                  {dayBookings.slice(0, 3).map((b) => {
                    const facName = getFacilityName(b.facilities);
                    return (
                      <a
                        key={b.id}
                        href={`/dashboard/bookings/${b.id}`}
                        className={cn(
                          "block text-xs px-1.5 py-0.5 rounded truncate leading-tight",
                          b.status === "confirmed" ? "bg-emerald-100 text-emerald-800" :
                          b.status === "pending_approval" ? "bg-blue-100 text-blue-800" :
                          b.status === "awaiting_payment" ? "bg-amber-100 text-amber-800" :
                          "bg-stone-100 text-stone-600"
                        )}
                        title={`${facName ?? ""} — ${b.customer_name}`}
                      >
                        {facName ?? b.booking_ref} — {b.customer_name}
                      </a>
                    );
                  })}
                  {dayBookings.length > 3 && (
                    <p className="text-xs text-stone-400 px-1">+{dayBookings.length - 3} more</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Legend */}
        <div className="flex flex-wrap gap-4 mt-4 text-xs text-stone-500">
          {[
            { color: "bg-emerald-100 text-emerald-800", label: "Confirmed" },
            { color: "bg-blue-100 text-blue-800", label: "Pending Approval" },
            { color: "bg-amber-100 text-amber-800", label: "Awaiting Payment" },
            { color: "bg-red-100 text-red-800", label: "Blocked / Maintenance" },
            { color: "bg-stone-100 text-stone-600", label: "Other" },
          ].map((l) => (
            <div key={l.label} className="flex items-center gap-1.5">
              <span className={cn("px-2 py-0.5 rounded text-xs font-medium", l.color)}>{l.label}</span>
            </div>
          ))}
        </div>
      </div>

      <BlockedDatesList blockedDates={allBlockedDates} />
    </div>
  );
}

export default async function CalendarPage({ searchParams }: CalendarPageProps) {
  const { month } = await searchParams;

  return (
    <div>
      <div className="mb-6">
        <h1 className="font-serif text-2xl font-bold text-stone-900">Calendar</h1>
        <p className="text-sm text-stone-500 mt-1">Monthly booking overview &amp; blocked dates</p>
      </div>
      <Suspense fallback={<div className="text-stone-400 text-sm">Loading calendar…</div>}>
        <CalendarContent monthParam={month} />
      </Suspense>
    </div>
  );
}
