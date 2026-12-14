"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { findOverlappingBlockedDate } from "@/lib/supabase/blocked-dates";
import { getReservationByToken } from "@/actions/reservations";
import { getBookingExpiry, calculateEndDate } from "@/lib/utils/dates";
import {
  sendBookingConfirmedEmail,
  sendBookingRejectedEmail,
} from "@/lib/resend";
import { sendBookingConfirmedWhatsApp } from "@/lib/whatsapp";
import type { Booking, BookingStatus } from "@/types/database";
import type { ActionResult, BookingFilters } from "@/types";
import type { BookingFormSchema } from "@/lib/validations/booking";

const SOCIETY_ID = process.env.NEXT_PUBLIC_SOCIETY_ID!;
const ADMIN_EMAIL = process.env.RESEND_FROM_EMAIL!;

// ---- helpers ----
async function verifyAdmin() {
  const serverClient = await createClient();
  const { data: { user } } = await serverClient.auth.getUser();
  return user;
}

// ============================================================
// CREATE BOOKING
// ============================================================

export async function createBooking(params: {
  facilityId: string;
  packageId: string;
  sessionToken: string;
  slotType: string;
  bookingDate: string;
  startTime?: string;
  endTime?: string;
  endDate?: string;
  baseAmount: number;
  totalAmount: number;
  gstPercentage?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  quantity?: number;
  formValues: BookingFormSchema;
  customerGstNumber?: string; // optional B2B GSTIN
}): Promise<ActionResult<{ bookingId: string; bookingRef: string; expiresAt: string }>> {
  const db = createAdminClient();

  // 1. Validate the temporary reservation is still valid
  const reservation = await getReservationByToken(params.sessionToken);
  if (!reservation) {
    return {
      success: false,
      error: "Your slot hold has expired. Please start the booking process again.",
    };
  }

  // 2. Compute end_date for multi-day types (server-side safety net)
  const endDate = params.endDate ?? calculateEndDate(params.bookingDate, params.slotType);

  // 3. Check if any selected date is blocked for this facility (or all facilities)
  const blocked = await findOverlappingBlockedDate({
    facilityId: params.facilityId,
    startDate: params.bookingDate,
    endDate,
  });
  if (blocked) {
    return {
      success: false,
      error: `This facility is blocked on the selected date(s)${blocked.reason ? ` (${blocked.reason})` : ""}. Please choose another date.`,
    };
  }

  // 4. Release the user's own temp reservation FIRST so it doesn't
  //    conflict with the availability check (which also checks temp_reservations)
  await db
    .from("temporary_reservations")
    .delete()
    .eq("session_token", params.sessionToken);

  // 5. Double-booking prevention: use Supabase function to check availability
  const { data: isAvailable, error: checkError } = await db.rpc(
    "check_slot_availability",
    {
      p_facility_id: params.facilityId,
      p_booking_date: params.bookingDate,
      p_start_time: params.startTime ?? null,
      p_end_time: params.endTime ?? null,
      p_slot_type: params.slotType,
      p_exclude_id: null,
      p_end_date: endDate ?? null,
      p_quantity: params.quantity ?? 1,
    }
  );

  if (checkError) {
    console.error("[createBooking] availability check error:", checkError);
    return { success: false, error: "Could not verify slot availability. Please try again." };
  }

  if (!isAvailable) {
    return {
      success: false,
      error: "This slot was just booked by someone else. Please select a different date or slot.",
    };
  }

  // 3. Generate booking ref
  const { data: refData, error: refError } = await db.rpc("generate_booking_ref");
  if (refError || !refData) {
    return { success: false, error: "Could not generate booking reference." };
  }

  const bookingRef = refData as string;
  const expiresAt = getBookingExpiry();
  const { formValues } = params;

  // 5. Insert booking
  const { data: booking, error: insertError } = await db
    .from("bookings")
    .insert({
      booking_ref: bookingRef,
      facility_id: params.facilityId,
      society_id: SOCIETY_ID,
      package_id: params.packageId,
      customer_name: formValues.customerName,
      customer_email: formValues.customerEmail,
      customer_phone: formValues.customerPhone,
      is_resident: formValues.isResident,
      house_number: formValues.houseNumber ?? null,
      reference_resident: formValues.referenceResident ?? null,
      event_purpose: formValues.eventPurpose,
      guest_count: formValues.guestCount ?? null,
      booking_date: params.bookingDate,
      start_time: params.startTime ?? null,
      end_time: params.endTime ?? null,
      end_date: endDate,
      slot_type: params.slotType,
      quantity: params.quantity ?? 1,
      base_amount: params.baseAmount,
      discount_amount: 0,
      total_amount: params.totalAmount,
      gst_percentage: params.gstPercentage ?? 0,
      cgst_amount: params.cgstAmount ?? 0,
      sgst_amount: params.sgstAmount ?? 0,
      customer_gst_number: params.customerGstNumber?.trim().toUpperCase() || null,
      status: "awaiting_payment",
      expires_at: expiresAt,
    })
    .select("id, booking_ref, expires_at")
    .single();

  if (insertError || !booking) {
    console.error("[createBooking] insert error:", insertError);
    return { success: false, error: "Failed to create booking. Please try again." };
  }

  // 5. Temp reservation was already deleted before availability check above

  // 6. Fetch facility name for emails
  const { data: facility } = await db
    .from("facilities")
    .select("name")
    .eq("id", params.facilityId)
    .single();

  const facilityName = facility?.name ?? "Facility";

  // 7. Emails removed as per user request to save quota

  return {
    success: true,
    data: { bookingId: booking.id, bookingRef: booking.booking_ref, expiresAt },
  };
}

// ============================================================
// UPLOAD PAYMENT PROOF
// ============================================================

export async function uploadPaymentProof(params: {
  bookingId: string;
  paymentProofUrl: string;
  paymentPublicId: string;
  paymentReference: string;
}): Promise<ActionResult> {
  const db = createAdminClient();

  const { data: booking, error: fetchError } = await db
    .from("bookings")
    .select("id, booking_ref, status, expires_at, customer_email, customer_name, facility_id")
    .eq("id", params.bookingId)
    .single();

  if (fetchError || !booking) {
    return { success: false, error: "Booking not found." };
  }

  // Check booking hasn't expired or been cancelled
  if (booking.status === "expired" || booking.status === "cancelled") {
    return { success: false, error: "This booking has expired or been cancelled." };
  }

  if (booking.expires_at && new Date(booking.expires_at) < new Date()) {
    // Mark as expired
    await db.from("bookings").update({ status: "expired" }).eq("id", params.bookingId);
    return { success: false, error: "Your booking has expired. Please book again." };
  }

  // ── UTR / Reference uniqueness check ──────────────────────────────────────
  // A UTR is globally unique across all of India's UPI network. If the same
  // UTR already exists in our system it means the user is either re-submitting
  // a previous payment (mistake) or attempting fraud.
  const normalizedRef = params.paymentReference.trim().toUpperCase();
  const { data: existingUTR } = await db
    .from("bookings")
    .select("id, booking_ref, status")
    .ilike("payment_reference", normalizedRef)
    .neq("id", params.bookingId)          // exclude this booking itself
    .not("status", "in", "(expired,rejected,cancelled)") // only active/confirmed ones count
    .maybeSingle();

  if (existingUTR) {
    console.warn(
      `[uploadPaymentProof] Duplicate UTR attempt: "${normalizedRef}" already used on booking ${
        existingUTR.booking_ref
      } (status: ${existingUTR.status})`
    );
    return {
      success: false,
      error:
        "This UTR / transaction reference number has already been used for another booking. " +
        "Please check the correct UTR from your payment app. If you believe this is an error, contact us on WhatsApp.",
    };
  }

  const { error: updateError } = await db
    .from("bookings")
    .update({
      payment_proof_url: params.paymentProofUrl,
      payment_public_id: params.paymentPublicId,
      payment_reference: normalizedRef, // save the normalised value for consistency with the unique index
      payment_uploaded_at: new Date().toISOString(),
      status: "pending_approval",
      expires_at: null, // clear the expiry once payment is submitted
    })
    .eq("id", params.bookingId);

  if (updateError) {
    console.error("[uploadPaymentProof]", updateError);
    return { success: false, error: "Failed to save payment details. Please try again." };
  }

  // Fetch facility name for emails
  const { data: facility } = await db
    .from("facilities")
    .select("name")
    .eq("id", booking.facility_id)
    .single();

  const facilityName = facility?.name ?? "Facility";

  // Emails removed as per user request to save quota

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/bookings");
  revalidatePath("/dashboard/bookings/active");
  revalidatePath("/dashboard/calendar");
  revalidatePath(`/dashboard/bookings/${params.bookingId}`);

  return { success: true };
}

// ============================================================
// FETCH BOOKINGS (Admin)
// ============================================================

export async function getBookings(filters: BookingFilters = {}): Promise<
  ActionResult<{ bookings: Booking[]; total: number }>
> {
  const user = await verifyAdmin();
  if (!user) return { success: false, error: "Unauthorized" };

  const db = createAdminClient();
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 20;
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  let query = db
    .from("bookings")
    .select("*, facility:facilities(id,name,slug,thumbnail_url)", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(from, to);

  if (filters.status && filters.status !== "all") {
    query = query.eq("status", filters.status);
  }
  if (filters.facilityId) {
    query = query.eq("facility_id", filters.facilityId);
  }
  if (filters.dateFrom) {
    query = query.gte("booking_date", filters.dateFrom);
  }
  if (filters.dateTo) {
    query = query.lte("booking_date", filters.dateTo);
  }
  if (filters.search) {
    const term = filters.search.trim();
    // If the search term is a pure number, also search invoice_number directly.
    // Supabase PostgREST doesn't support casting in .or() text filters,
    // so we handle numeric-only searches as a separate eq on invoice_number.
    const isNumeric = /^\d+$/.test(term);
    if (isNumeric) {
      query = query.or(
        `customer_name.ilike.%${term}%,customer_email.ilike.%${term}%,booking_ref.ilike.%${term}%,customer_phone.ilike.%${term}%,invoice_number.eq.${term}`
      );
    } else {
      query = query.or(
        `customer_name.ilike.%${term}%,customer_email.ilike.%${term}%,booking_ref.ilike.%${term}%,customer_phone.ilike.%${term}%`
      );
    }
  }

  const { data, count, error } = await query;

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data: { bookings: (data ?? []) as unknown as Booking[], total: count ?? 0 } };
}

// ============================================================
// GET ACTIVE BOOKINGS (For renewal alerts)
// ============================================================

export async function getActiveBookings(): Promise<ActionResult<Booking[]>> {
  const user = await verifyAdmin();
  if (!user) return { success: false, error: "Unauthorized" };

  const db = createAdminClient();
  const today = new Date().toISOString().split("T")[0];

  const { data, error } = await db
    .from("bookings")
    .select("*, facility:facilities(id,name), package:facility_packages(id,name,type)")
    .in("status", ["confirmed", "completed"])
    .gte("end_date", today)
    .order("end_date", { ascending: true });

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data: (data ?? []) as unknown as Booking[] };
}

// ============================================================
// GET SINGLE BOOKING
// ============================================================

export async function getBookingById(id: string): Promise<ActionResult<Booking>> {
  const user = await verifyAdmin();
  if (!user) return { success: false, error: "Unauthorized" };

  const db = createAdminClient();
  const { data, error } = await db
    .from("bookings")
    .select("*, facility:facilities(id,name,slug,thumbnail_url), package:facility_packages(id,name,type)")
    .eq("id", id)
    .single();

  if (error || !data) {
    return { success: false, error: "Booking not found." };
  }
  return { success: true, data: data as unknown as Booking };
}

export async function getBookingByRef(ref: string): Promise<ActionResult<Booking>> {
  const db = createAdminClient();
  const { data, error } = await db
    .from("bookings")
    .select("*, facility:facilities(id,name,slug,thumbnail_url)")
    .eq("booking_ref", ref)
    .single();

  if (error || !data) {
    return { success: false, error: "Booking not found." };
  }

  const user = await verifyAdmin();
  const booking = data as unknown as Booking;

  if (!user) {
    // Sanitize sensitive info for non-admins
    booking.customer_phone = booking.customer_phone.replace(/.(?=.{4})/g, '*');
    booking.customer_email = booking.customer_email ? booking.customer_email.replace(/.(?=.*@)/g, '*') : '';
    booking.admin_notes = null;
    booking.house_number = booking.house_number ? '***' : null;
    booking.reference_resident = booking.reference_resident ? '***' : null;
  }

  return { success: true, data: booking };
}

// ============================================================
// ADMIN: UPDATE BOOKING STATUS
// ============================================================

export async function updateBookingStatus(params: {
  bookingId: string;
  status: BookingStatus;
  adminNotes?: string;
  rejectionReason?: string;
  paymentMode?: string; // cash | upi | cheque | bank_transfer | other
}): Promise<ActionResult> {
  const serverClient = await createClient();
  const { data: { user } } = await serverClient.auth.getUser();
  if (!user) return { success: false, error: "Unauthorized" };

  const db = createAdminClient();

  // approved_by / cancelled_by have FK → admins(id).
  // Check if the logged-in user exists in admins; fall back to null if not seeded.
  const { data: adminRecord } = await db
    .from("admins")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();

  const adminId: string | null = adminRecord?.id ?? null;

  const update: Record<string, unknown> = {
    status: params.status,
    admin_notes: params.adminNotes ?? null,
  };

  if (params.status === "confirmed") {
    update.approved_by = adminId;
    update.approved_at = new Date().toISOString();
    if (params.paymentMode) {
      update.payment_mode = params.paymentMode;
    }
    // Belt-and-suspenders: assign invoice number here in JS if the DB trigger
    // hasn't already done it (e.g. running on older DB without the trigger).
    // The trigger is the primary mechanism; this is a safe fallback.
    const { data: currentBooking } = await db
      .from("bookings")
      .select("invoice_number")
      .eq("id", params.bookingId)
      .single();
    if (!currentBooking?.invoice_number) {
      const { data: maxRow } = await db
        .from("bookings")
        .select("invoice_number")
        .eq("society_id", SOCIETY_ID)
        .not("invoice_number", "is", null)
        .order("invoice_number", { ascending: false })
        .limit(1)
        .single();
      update.invoice_number = ((maxRow as any)?.invoice_number ?? 0) + 1;
    }
  }
  if (params.status === "rejected") {
    update.rejection_reason = params.rejectionReason ?? null;
  }
  if (params.status === "cancelled") {
    update.cancelled_by = adminId;
    update.cancelled_at = new Date().toISOString();
  }
  if (params.status === "completed") {
    update.completed_at = new Date().toISOString();
  }

  const { error } = await db
    .from("bookings")
    .update(update)
    .eq("id", params.bookingId);

  if (error) return { success: false, error: error.message };

  // Send email notifications server-side (never from client)
  if (params.status === "confirmed" || params.status === "rejected") {
    const { data: bookingData } = await db
      .from("bookings")
      .select("customer_email, customer_name, customer_phone, total_amount, booking_ref, booking_date, start_time, end_time, slot_type, facility:facilities(name)")
      .eq("id", params.bookingId)
      .single();

    if (bookingData) {
      const facilityName = (bookingData as any).facility?.name ?? "Facility";
      if (params.status === "confirmed") {
        await sendBookingConfirmedEmail({
          to: bookingData.customer_email,
          name: bookingData.customer_name,
          bookingRef: bookingData.booking_ref,
          facilityName,
          bookingDate: bookingData.booking_date,
          startTime: bookingData.start_time ?? undefined,
          endTime: bookingData.end_time ?? undefined,
        }).catch((e) => console.error("[updateBookingStatus] confirm email:", e));

        if (bookingData.customer_phone) {
          await sendBookingConfirmedWhatsApp({
            phone: bookingData.customer_phone,
            name: bookingData.customer_name,
            bookingRef: bookingData.booking_ref,
            facilityName,
            date: bookingData.booking_date,
            amount: String(bookingData.total_amount ?? 0),
            startTime: bookingData.start_time ?? undefined,
            endTime: bookingData.end_time ?? undefined,
            slotType: bookingData.slot_type ?? undefined,
          }).catch((e) => console.error("[updateBookingStatus] whatsapp:", e));
        }
      }
      if (params.status === "rejected") {
        await sendBookingRejectedEmail({
          to: bookingData.customer_email,
          name: bookingData.customer_name,
          bookingRef: bookingData.booking_ref,
          facilityName,
          reason: params.rejectionReason,
        }).catch((e) => console.error("[updateBookingStatus] reject email:", e));
      }
    }
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/bookings");
  revalidatePath("/dashboard/bookings/active");
  revalidatePath("/dashboard/calendar");
  revalidatePath(`/dashboard/bookings/${params.bookingId}`);

  return { success: true };
}

// ============================================================
// EXPIRE STALE AWAITING_PAYMENT BOOKINGS (called by cron)
// ============================================================

export async function expireStaleBookings(): Promise<ActionResult<{ count: number }>> {
  const db = createAdminClient();
  const { data, error } = await db
    .from("bookings")
    .update({ status: "expired" })
    .eq("status", "awaiting_payment")
    .lt("expires_at", new Date().toISOString())
    .select("id");

  if (error) {
    return { success: false, error: error.message };
  }
  return { success: true, data: { count: data?.length ?? 0 } };
}

// ============================================================
// GET AVAILABILITY for a facility on a date
// ============================================================

export async function getFacilityAvailability(params: {
  facilityId: string;
  dates: string[]; // array of "yyyy-MM-dd" strings
}): Promise<Record<string, "available" | "partial" | "booked">> {
  const db = createAdminClient();

  const minDate = params.dates[0];
  const maxDate = params.dates[params.dates.length - 1];

  const { data: bookings } = await db
    .from("bookings")
    .select("booking_date, end_date, slot_type, start_time, end_time, status, expires_at")
    .eq("facility_id", params.facilityId)
    .not("status", "in", "(rejected,cancelled,expired)")
    .lte("booking_date", maxDate);

  const { data: tempRes } = await db
    .from("temporary_reservations")
    .select("booking_date, end_date, slot_type, start_time, end_time")
    .eq("facility_id", params.facilityId)
    .gt("expires_at", new Date().toISOString())
    .lte("booking_date", maxDate);

  const { data: blockedDates } = await db
    .from("blocked_dates")
    .select("start_date, end_date")
    .eq("society_id", SOCIETY_ID)
    .or(`facility_id.eq.${params.facilityId},facility_id.is.null`)
    .lte("start_date", maxDate)
    .gte("end_date", minDate);

  const nowMs = Date.now();
  const validBookings = [
    ...(bookings ?? []).filter((b: any) =>
      !(b.status === "awaiting_payment" && b.expires_at && new Date(b.expires_at).getTime() < nowMs)
    ),
    ...(tempRes ?? [])
  ].filter((b: any) => {
    const bEnd = b.end_date || b.booking_date;
    return bEnd >= minDate;
  });

  const result: Record<string, "available" | "partial" | "booked"> = {};

  for (const date of params.dates) {
    const isBlocked = (blockedDates ?? []).some(
      (bd: any) => date >= bd.start_date && date <= bd.end_date
    );
    if (isBlocked) {
      result[date] = "booked";
      continue;
    }

    const dayBookings = validBookings.filter((b: any) => {
      const bEnd = b.end_date || b.booking_date;
      return date >= b.booking_date && date <= bEnd;
    });

    if (dayBookings.length === 0) {
      result[date] = "available";
    } else if (
      dayBookings.some((b: any) =>
        ["half_day", "full_day", "monthly", "quarterly", "half_yearly", "yearly"].includes(b.slot_type)
      )
    ) {
      result[date] = "booked";
    } else {
      // For hourly — mark booked if 6+ slots taken (conservative threshold)
      result[date] = dayBookings.length >= 6 ? "booked" : "partial";
    }
  }

  return result;
}

// ============================================================
// GET BOOKED TIME SLOTS for a facility on a specific date
// ============================================================
export async function getBookedTimeSlots(params: {
  facilityId: string;
  date: string; // "yyyy-MM-dd"
}): Promise<{ start_time: string; end_time: string }[]> {
  const db = createAdminClient();

  const blocked = await findOverlappingBlockedDate({
    facilityId: params.facilityId,
    startDate: params.date,
    endDate: params.date,
  });
  if (blocked) {
    return [{ start_time: "00:00", end_time: "23:59" }];
  }

  const { data: bookings } = await db
    .from("bookings")
    .select("booking_date, end_date, start_time, end_time, status, expires_at")
    .eq("facility_id", params.facilityId)
    .not("status", "in", "(rejected,cancelled,expired)")
    .lte("booking_date", params.date);

  const { data: tempRes } = await db
    .from("temporary_reservations")
    .select("booking_date, end_date, start_time, end_time")
    .eq("facility_id", params.facilityId)
    .gt("expires_at", new Date().toISOString())
    .lte("booking_date", params.date);

  const nowMs = Date.now();
  const slots = [
    ...(bookings ?? []).filter((b: any) =>
      // Exclude lapsed awaiting_payment — 15-min window expired
      !(b.status === "awaiting_payment" && b.expires_at && new Date(b.expires_at).getTime() < nowMs)
    ),
    ...(tempRes ?? []),
  ].filter((b: any) => {
    const bEnd = b.end_date || b.booking_date;
    return params.date >= b.booking_date && params.date <= bEnd && b.start_time && b.end_time;
  }) as { start_time: string; end_time: string }[];

  return slots;
}

// ============================================================
// DASHBOARD KPIs
// ============================================================

export async function getDashboardKPIs() {
  const user = await verifyAdmin();
  if (!user) throw new Error("Unauthorized");

  // Admin layout already ensures the user is authenticated before this is called.
  // We use the service-role admin client directly to bypass RLS and fetch real data.
  const db = createAdminClient();
  const now = new Date();
  const today = now.toISOString().split("T")[0];
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split("T")[0];

  // Revenue counts confirmed + completed bookings (completed = event already happened)
  const [totalRevResult, monthRevResult, totalBookResult, pendingResult, upcomingResult] =
    await Promise.all([
      db
        .from("bookings")
        .select("total_amount")
        .in("status", ["confirmed", "completed"]),
      db
        .from("bookings")
        .select("total_amount")
        .in("status", ["confirmed", "completed"])
        .gte("booking_date", monthStart),
      db.from("bookings").select("id", { count: "exact", head: true }),
      db
        .from("bookings")
        .select("id", { count: "exact", head: true })
        .eq("status", "pending_approval"),
      db
        .from("bookings")
        .select("id", { count: "exact", head: true })
        .in("status", ["confirmed", "completed"])
        .gte("booking_date", today),
    ]);

  // Log any errors so they appear in server/Vercel logs
  if (totalRevResult.error) console.error("[KPI] totalRev:", totalRevResult.error);
  if (monthRevResult.error) console.error("[KPI] monthRev:", monthRevResult.error);
  if (totalBookResult.error) console.error("[KPI] totalBook:", totalBookResult.error);
  if (pendingResult.error) console.error("[KPI] pending:", pendingResult.error);
  if (upcomingResult.error) console.error("[KPI] upcoming:", upcomingResult.error);

  const totalRevenue = (totalRevResult.data ?? []).reduce(
    (sum, b) => sum + Number(b.total_amount ?? 0),
    0
  );
  const monthlyRevenue = (monthRevResult.data ?? []).reduce(
    (sum, b) => sum + Number(b.total_amount ?? 0),
    0
  );

  // Most booked facility (exclude rejected/cancelled/expired)
  const { data: facilityBookings, error: facError } = await db
    .from("bookings")
    .select("facility_id, facilities(name)")
    .not("status", "in", "(rejected,cancelled,expired)");

  if (facError) console.error("[KPI] facilityBookings:", facError);

  const facilityCount: Record<string, { count: number; name: string }> = {};
  for (const b of facilityBookings ?? []) {
    const fid = b.facility_id;
    if (!facilityCount[fid]) {
      facilityCount[fid] = { count: 0, name: (b as any).facilities?.name ?? "" };
    }
    facilityCount[fid].count++;
  }

  const mostBooked = Object.values(facilityCount).sort((a, b) => b.count - a.count)[0];

  return {
    totalRevenue,
    monthlyRevenue,
    totalBookings: totalBookResult.count ?? 0,
    pendingApprovals: pendingResult.count ?? 0,
    upcomingBookings: upcomingResult.count ?? 0,
    occupancyRate: 0,
    mostBookedFacility: mostBooked?.name ?? null,
  };
}

// ============================================================
// USER SELF-SERVICE CANCELLATION (no login — phone match only)
// ============================================================

export async function cancelBookingByUser(params: {
  bookingRef: string;
  phone: string; // must exactly match booking.customer_phone
}): Promise<ActionResult<{
  refundAmount: number;
  deductionAmount: number;
  deductionPercent: number;
  label: string;
}>> {
  const { calculateCancellationRefund } = await import("@/lib/cancellation-policy");
  const db = createAdminClient();

  // 1. Fetch the booking
  const { data: booking, error: fetchError } = await db
    .from("bookings")
    .select("id, booking_ref, customer_phone, status, booking_date, total_amount, cancelled_by_user")
    .eq("booking_ref", params.bookingRef.trim().toUpperCase())
    .single();

  if (fetchError || !booking) {
    return { success: false, error: "Booking not found." };
  }

  // 2. Phone match verification
  const normalisePhone = (p: string) => p.replace(/\D/g, "").slice(-10);
  if (normalisePhone(booking.customer_phone) !== normalisePhone(params.phone)) {
    return { success: false, error: "Mobile number does not match our records for this booking." };
  }

  // 3. Status check — only awaiting_payment and confirmed are user-cancellable
  const cancellableStatuses = ["awaiting_payment", "confirmed"];
  if (!cancellableStatuses.includes(booking.status)) {
    const messages: Record<string, string> = {
      pending_approval: "Your payment is under review. Please contact the clubhouse office to cancel.",
      cancelled: "This booking is already cancelled.",
      rejected: "This booking was already rejected.",
      completed: "This booking is already completed and cannot be cancelled.",
      expired: "This booking has expired.",
    };
    return {
      success: false,
      error: messages[booking.status] ?? "This booking cannot be cancelled.",
    };
  }

  // 4. Compute refund
  // awaiting_payment = no money sent yet → always full refund
  let refund = {
    daysUntilBooking: 0,
    deductionPercent: 0,
    deductionAmount: 0,
    refundAmount: booking.total_amount,
    label: "Full refund — payment not yet submitted",
  };

  if (booking.status === "confirmed") {
    refund = calculateCancellationRefund(booking.booking_date, Number(booking.total_amount));
  }

  // 5. Update booking
  const { error: updateError } = await db
    .from("bookings")
    .update({
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      cancelled_by: null, // user cancellation — no admin FK
      cancelled_by_user: true,
      cancellation_reason: refund.label,
      refund_amount: refund.refundAmount,
      admin_notes: `Self-service cancellation by customer. Refund: ₹${refund.refundAmount} (${refund.deductionPercent}% deducted).`,
    })
    .eq("id", booking.id);

  if (updateError) {
    console.error("[cancelBookingByUser]", updateError);
    return { success: false, error: "Failed to cancel booking. Please try again." };
  }

  return {
    success: true,
    data: {
      refundAmount: refund.refundAmount,
      deductionAmount: refund.deductionAmount,
      deductionPercent: refund.deductionPercent,
      label: refund.label,
    },
  };
}

// ============================================================
// ADMIN MANUAL BOOKING (walk-in / owner / guest / cash)
// ============================================================

export async function createAdminBooking(params: {
  facilityId: string;
  packageId: string;
  slotType: string;
  bookingDate: string;
  startTime?: string;
  endTime?: string;
  endDate?: string;
  baseAmount: number;
  totalAmount: number;
  gstPercentage?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  isGstInclusive?: boolean;
  quantity?: number;
  paymentType: "upi" | "cash" | "complimentary" | "deferred";
  status: "confirmed" | "awaiting_payment";
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  isResident: boolean;
  houseNumber?: string;
  referenceResident?: string;
  eventPurpose: string;
  guestCount?: number;
  adminNotes?: string;
}): Promise<ActionResult<{ bookingId: string; bookingRef: string }>> {
  // 1. Verify admin is logged in
  const serverClient = await createClient();
  const { data: { user } } = await serverClient.auth.getUser();
  if (!user) return { success: false, error: "Unauthorized" };

  const db = createAdminClient();

  // 2. Check admin record
  const { data: adminRecord } = await db
    .from("admins")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();
  const adminId: string | null = adminRecord?.id ?? null;

  const { calculateEndDate } = await import("@/lib/utils/dates");
  const endDate = params.endDate ?? calculateEndDate(params.bookingDate, params.slotType);

  // 2b. Check if any selected date is blocked for this facility (or all facilities)
  const blocked = await findOverlappingBlockedDate({
    facilityId: params.facilityId,
    startDate: params.bookingDate,
    endDate,
  });
  if (blocked) {
    return {
      success: false,
      error: `This facility is blocked on the selected date(s)${blocked.reason ? ` (${blocked.reason})` : ""}. Unblock the dates from Calendar first or choose another date.`,
    };
  }

  // 3. Double-booking prevention (still enforced for admin bookings)
  const { data: isAvailable, error: checkError } = await db.rpc(
    "check_slot_availability",
    {
      p_facility_id: params.facilityId,
      p_booking_date: params.bookingDate,
      p_start_time: params.startTime ?? null,
      p_end_time: params.endTime ?? null,
      p_slot_type: params.slotType,
      p_exclude_id: null,
      p_end_date: endDate ?? null,
      p_quantity: params.quantity ?? 1,
    }
  );

  if (checkError) {
    console.error("[createAdminBooking] availability check error:", checkError);
    return { success: false, error: "Could not verify slot availability. Please try again." };
  }

  if (!isAvailable) {
    return {
      success: false,
      error: "This slot is already booked. Please select a different date or time slot.",
    };
  }

  // 4. Generate booking ref
  const { data: refData, error: refError } = await db.rpc("generate_booking_ref");
  if (refError || !refData) {
    return { success: false, error: "Could not generate booking reference." };
  }

  const bookingRef = refData as string;

  // 5. Build update object based on status
  const now = new Date().toISOString();
  let statusFields: Record<string, unknown> = params.status === "confirmed"
    ? { approved_by: adminId, approved_at: now }
    : {};

  // If creating directly as confirmed, pre-assign the next invoice number
  if (params.status === "confirmed") {
    const { data: maxRow } = await db
      .from("bookings")
      .select("invoice_number")
      .eq("society_id", SOCIETY_ID)
      .not("invoice_number", "is", null)
      .order("invoice_number", { ascending: false })
      .limit(1)
      .single();
    statusFields.invoice_number = ((maxRow as any)?.invoice_number ?? 0) + 1;
  }

  // 6. Insert booking
  const { data: booking, error: insertError } = await db
    .from("bookings")
    .insert({
      booking_ref: bookingRef,
      facility_id: params.facilityId,
      society_id: SOCIETY_ID,
      package_id: params.packageId,
      customer_name: params.customerName,
      customer_email: params.customerEmail,
      customer_phone: params.customerPhone,
      is_resident: params.isResident,
      house_number: params.houseNumber ?? null,
      reference_resident: params.referenceResident ?? null,
      event_purpose: params.eventPurpose || "Facility Booking",
      guest_count: params.guestCount ?? null,
      booking_date: params.bookingDate,
      start_time: params.startTime ?? null,
      end_time: params.endTime ?? null,
      end_date: endDate,
      slot_type: params.slotType,
      quantity: params.quantity ?? 1,
      base_amount: params.baseAmount,
      discount_amount: 0,
      total_amount: params.totalAmount,
      gst_percentage: params.gstPercentage ?? 0,
      cgst_amount: params.cgstAmount ?? 0,
      sgst_amount: params.sgstAmount ?? 0,
      is_gst_inclusive: params.isGstInclusive ?? true,
      status: params.status,
      payment_type: params.paymentType,
      is_admin_booking: true,
      admin_notes: params.adminNotes ?? null,
      expires_at: null, // admin bookings don't expire
      ...statusFields,
    })
    .select("id, booking_ref")
    .single();

  if (insertError || !booking) {
    console.error("[createAdminBooking] insert error:", insertError);
    return { success: false, error: "Failed to create booking. Please try again." };
  }

  // Send WhatsApp if confirmed
  if (params.status === "confirmed" && params.customerPhone) {
    const { data: facility } = await db.from("facilities").select("name").eq("id", params.facilityId).single();
    await sendBookingConfirmedWhatsApp({
      phone: params.customerPhone,
      name: params.customerName,
      bookingRef: booking.booking_ref,
      facilityName: facility?.name ?? "Facility",
      date: params.bookingDate,
      amount: String(params.totalAmount),
      startTime: params.startTime,
      endTime: params.endTime,
      slotType: params.slotType,
    }).catch((e) => console.error("[createAdminBooking] whatsapp:", e));
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/bookings");
  revalidatePath("/dashboard/bookings/active");
  revalidatePath("/dashboard/calendar");

  return {
    success: true,
    data: { bookingId: booking.id, bookingRef: booking.booking_ref },
  };
}

// ============================================================
// ADMIN: EDIT BOOKING NAME & DATE (preserves amenities & price)
// ============================================================

export async function updateBookingDetails(params: {
  bookingId: string;
  customerName: string;
  bookingDate: string;
  endDate?: string | null;
}): Promise<ActionResult<{ bookingDate: string; endDate: string | null }>> {
  const user = await verifyAdmin();
  if (!user) return { success: false, error: "Unauthorized" };

  const trimmedName = params.customerName.trim();
  if (trimmedName.length < 2) {
    return { success: false, error: "Customer name must be at least 2 characters." };
  }

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(params.bookingDate)) {
    return { success: false, error: "Please enter a valid start date." };
  }
  if (params.endDate && !datePattern.test(params.endDate)) {
    return { success: false, error: "Please enter a valid end date." };
  }

  const db = createAdminClient();

  const { data: existing, error: fetchErr } = await db
    .from("bookings")
    .select(
      "id, facility_id, slot_type, booking_date, end_date, start_time, end_time, quantity, status, customer_name"
    )
    .eq("id", params.bookingId)
    .single();

  if (fetchErr || !existing) {
    return { success: false, error: "Booking not found." };
  }

  let resolvedEndDate: string | null;
  const isFixedPackage = ["monthly", "quarterly", "half_yearly", "yearly"].includes(
    existing.slot_type
  );

  if (isFixedPackage) {
    resolvedEndDate = calculateEndDate(params.bookingDate, existing.slot_type);
  } else if (params.endDate && params.endDate.trim() !== "") {
    if (params.endDate < params.bookingDate) {
      return { success: false, error: "End date cannot be earlier than start date." };
    }
    resolvedEndDate = params.endDate;
  } else if (existing.end_date === null) {
    resolvedEndDate = null;
  } else {
    resolvedEndDate = params.bookingDate;
  }

  const datesChanged =
    params.bookingDate !== existing.booking_date ||
    (resolvedEndDate ?? null) !== (existing.end_date ?? null);

  if (datesChanged && !["rejected", "cancelled", "expired"].includes(existing.status)) {
    const blocked = await findOverlappingBlockedDate({
      facilityId: existing.facility_id,
      startDate: params.bookingDate,
      endDate: resolvedEndDate,
    });
    if (blocked) {
      return {
        success: false,
        error: `Selected date(s) are blocked${blocked.reason ? ` (${blocked.reason})` : ""}. Please unblock first or pick another date.`,
      };
    }

    const { data: isAvailable, error: checkError } = await db.rpc(
      "check_slot_availability",
      {
        p_facility_id: existing.facility_id,
        p_booking_date: params.bookingDate,
        p_start_time: existing.start_time ?? null,
        p_end_time: existing.end_time ?? null,
        p_slot_type: existing.slot_type,
        p_exclude_id: existing.id,
        p_end_date: resolvedEndDate ?? null,
        p_quantity: existing.quantity ?? 1,
      }
    );

    if (checkError) {
      console.error("[updateBookingDetails] availability check error:", checkError);
      return { success: false, error: "Could not verify slot availability. Please try again." };
    }

    if (!isAvailable) {
      return {
        success: false,
        error: "The selected date(s) are not available for this facility/slot. Please choose another date.",
      };
    }
  }

  const { error: updateErr } = await db
    .from("bookings")
    .update({
      customer_name: trimmedName,
      booking_date: params.bookingDate,
      end_date: resolvedEndDate,
    })
    .eq("id", params.bookingId);

  if (updateErr) {
    return { success: false, error: updateErr.message };
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/bookings");
  revalidatePath("/dashboard/bookings/active");
  revalidatePath("/dashboard/calendar");
  revalidatePath(`/dashboard/bookings/${params.bookingId}`);

  return {
    success: true,
    data: { bookingDate: params.bookingDate, endDate: resolvedEndDate },
  };
}
