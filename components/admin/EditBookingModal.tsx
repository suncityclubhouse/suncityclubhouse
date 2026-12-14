"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { addDays, differenceInCalendarDays, format, parseISO } from "date-fns";
import { toast } from "sonner";
import { Loader2, Pencil, AlertCircle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateBookingDetails } from "@/actions/bookings";
import { calculateEndDate, formatTimeDisplay } from "@/lib/utils/dates";
import { formatINR } from "@/lib/utils/formatters";

export interface EditableBooking {
  id: string;
  booking_ref: string;
  customer_name: string;
  booking_date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  slot_type: string;
  status: string;
  total_amount: number;
  facility?: { name?: string | null } | null;
}

interface EditBookingModalProps {
  booking: EditableBooking | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FIXED_MULTI_DAY_TYPES = ["monthly", "quarterly", "half_yearly", "yearly"];

export function EditBookingModal({ booking, open, onOpenChange }: EditBookingModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        {booking && (
          <EditBookingForm
            key={`${booking.id}-${booking.booking_date}-${booking.end_date ?? ""}-${booking.customer_name}`}
            booking={booking}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function EditBookingForm({
  booking,
  onClose,
}: {
  booking: EditableBooking;
  onClose: () => void;
}) {
  const router = useRouter();
  const [customerName, setCustomerName] = useState(booking.customer_name ?? "");
  const [bookingDate, setBookingDate] = useState(booking.booking_date ?? "");
  const [endDate, setEndDate] = useState(booking.end_date ?? "");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isFixedPackage = FIXED_MULTI_DAY_TYPES.includes(booking.slot_type);
  const hasEditableEndDate = booking.end_date !== null && !isFixedPackage;

  const origSpanDays = (() => {
    if (!booking.end_date || !booking.booking_date) return 0;
    const diff = differenceInCalendarDays(
      parseISO(booking.end_date),
      parseISO(booking.booking_date)
    );
    return diff >= 0 ? diff : 0;
  })();

  const handleStartDateChange = (newStart: string) => {
    setBookingDate(newStart);
    setErrorMsg(null);
    if (!newStart) return;

    if (isFixedPackage) {
      setEndDate(calculateEndDate(newStart, booking.slot_type) ?? "");
    } else if (hasEditableEndDate) {
      const shifted = addDays(parseISO(newStart), origSpanDays);
      setEndDate(format(shifted, "yyyy-MM-dd"));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (customerName.trim().length < 2) {
      setErrorMsg("Customer name must be at least 2 characters.");
      return;
    }
    if (!bookingDate) {
      setErrorMsg("Booking date is required.");
      return;
    }
    if (hasEditableEndDate && endDate && endDate < bookingDate) {
      setErrorMsg("End date cannot be earlier than start date.");
      return;
    }

    setSaving(true);
    try {
      const res = await updateBookingDetails({
        bookingId: booking.id,
        customerName: customerName.trim(),
        bookingDate,
        endDate: isFixedPackage
          ? calculateEndDate(bookingDate, booking.slot_type)
          : hasEditableEndDate
          ? endDate || bookingDate
          : null,
      });

      if (!res.success) {
        setErrorMsg(res.error ?? "Failed to update booking.");
        toast.error(res.error ?? "Failed to update booking.");
        return;
      }

      toast.success(`Booking ${booking.booking_ref} updated`);
      onClose();
      router.refresh();
    } catch {
      setErrorMsg("Something went wrong. Please try again.");
      toast.error("Something went wrong");
    } finally {
      setSaving(false);
    }
  };

  const slotSummary =
    booking.start_time && booking.end_time
      ? `${booking.slot_type.replace(/_/g, " ")} (${formatTimeDisplay(booking.start_time)} – ${formatTimeDisplay(booking.end_time)})`
      : booking.slot_type.replace(/_/g, " ");

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Pencil className="w-4 h-4 text-blue-600" />
          Edit Booking · <span className="font-mono text-sm">{booking.booking_ref}</span>
        </DialogTitle>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4 py-1">
        {/* Read-only context */}
        <div className="bg-stone-50 border border-stone-200 rounded-lg p-3 text-xs space-y-1">
          <div className="flex justify-between">
            <span className="text-stone-500">Facility</span>
            <span className="font-medium text-stone-800">{booking.facility?.name ?? "—"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-stone-500">Package / Slot</span>
            <span className="font-medium text-stone-800 capitalize">{slotSummary}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-stone-500">Amount (unchanged)</span>
            <span className="font-semibold text-stone-900">{formatINR(booking.total_amount)}</span>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="edit-customer-name">Customer Name *</Label>
          <Input
            id="edit-customer-name"
            value={customerName}
            onChange={(e) => {
              setCustomerName(e.target.value);
              setErrorMsg(null);
            }}
            placeholder="Customer full name"
            required
            minLength={2}
          />
        </div>

        <div className={`grid gap-3 ${hasEditableEndDate || isFixedPackage ? "grid-cols-2" : "grid-cols-1"}`}>
          <div className="space-y-1.5">
            <Label htmlFor="edit-booking-date">
              {hasEditableEndDate || isFixedPackage ? "Start Date *" : "Booking Date *"}
            </Label>
            <Input
              id="edit-booking-date"
              type="date"
              value={bookingDate}
              onChange={(e) => handleStartDateChange(e.target.value)}
              required
            />
          </div>

          {hasEditableEndDate && (
            <div className="space-y-1.5">
              <Label htmlFor="edit-end-date">End Date *</Label>
              <Input
                id="edit-end-date"
                type="date"
                min={bookingDate}
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  setErrorMsg(null);
                }}
                required
              />
            </div>
          )}

          {isFixedPackage && (
            <div className="space-y-1.5">
              <Label htmlFor="edit-end-date-ro">End Date (Auto)</Label>
              <Input
                id="edit-end-date-ro"
                type="date"
                value={endDate}
                readOnly
                disabled
                className="bg-stone-50"
              />
            </div>
          )}
        </div>

        <p className="text-[11px] text-stone-400">
          Slot availability and blocked dates are checked before saving. Amenities and price are not modified.
        </p>

        {errorMsg && (
          <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-600" />
            <span>{errorMsg}</span>
          </div>
        )}

        <DialogFooter className="pt-1">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={saving}
            style={{ background: "linear-gradient(135deg, #07377a, #08428C)" }}
            className="text-white gap-2"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save Changes
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
