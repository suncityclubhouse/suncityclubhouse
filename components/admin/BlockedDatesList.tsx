"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CalendarOff, Trash2, Loader2, Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { removeBlockedDate } from "@/actions/facilities";
import { formatShortDate } from "@/lib/utils/dates";

export interface BlockedDateItem {
  id: string;
  facility_id: string | null;
  start_date: string;
  end_date: string;
  reason: string | null;
  facility?: { id: string; name: string } | null;
  facilities?: { name: string } | null;
}

export function BlockedDatesList({ blockedDates }: { blockedDates: BlockedDateItem[] }) {
  const router = useRouter();
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [showPast, setShowPast] = useState(false);

  const today = new Date().toISOString().split("T")[0];
  const upcomingOrActive = blockedDates.filter((b) => b.end_date >= today);
  const past = blockedDates.filter((b) => b.end_date < today);
  const visible = showPast ? blockedDates : upcomingOrActive;

  const handleUnblock = async (id: string) => {
    setRemovingId(id);
    try {
      const res = await removeBlockedDate(id);
      if (!res.success) {
        toast.error(res.error ?? "Failed to unblock date");
        return;
      }
      toast.success("Date unblocked — facility is open for booking again");
      router.refresh();
    } catch {
      toast.error("Something went wrong");
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="bg-white border border-stone-200 rounded-xl p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-red-50 border border-red-100 flex items-center justify-center">
            <CalendarOff className="w-4 h-4 text-red-600" />
          </div>
          <div>
            <h3 className="font-medium text-stone-900 flex items-center gap-2">
              Blocked Dates
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-stone-100 text-stone-600">
                {upcomingOrActive.length} active
              </span>
            </h3>
            <p className="text-xs text-stone-500">
              Dates listed here cannot be booked by users or admins until unblocked.
            </p>
          </div>
        </div>

        {past.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowPast((v) => !v)}
            className="text-xs"
          >
            {showPast ? "Hide past" : `Show past (${past.length})`}
          </Button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="text-center py-8 border border-dashed border-stone-200 rounded-lg text-sm text-stone-400">
          No active or upcoming blocked dates.
        </div>
      ) : (
        <div className="divide-y divide-stone-100 border border-stone-100 rounded-lg overflow-hidden">
          {visible.map((bd) => {
            const facName = bd.facility?.name ?? bd.facilities?.name ?? "All Facilities";
            const isPast = bd.end_date < today;
            const dateLabel =
              bd.start_date === bd.end_date
                ? formatShortDate(bd.start_date)
                : `${formatShortDate(bd.start_date)} – ${formatShortDate(bd.end_date)}`;

            return (
              <div
                key={bd.id}
                className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${
                  isPast ? "bg-stone-50/60 opacity-70" : "bg-white"
                }`}
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-md bg-red-50 text-red-700 border border-red-100">
                      <Building2 className="w-3 h-3" />
                      {facName}
                    </span>
                    <span className="text-sm font-medium text-stone-900">{dateLabel}</span>
                    {isPast && (
                      <span className="text-[11px] uppercase tracking-wider text-stone-400 font-semibold">
                        Past
                      </span>
                    )}
                  </div>
                  {bd.reason && (
                    <p className="text-xs text-stone-500 truncate">{bd.reason}</p>
                  )}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={removingId === bd.id}
                  onClick={() => handleUnblock(bd.id)}
                  className="gap-1.5 text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700"
                >
                  {removingId === bd.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  Unblock
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
