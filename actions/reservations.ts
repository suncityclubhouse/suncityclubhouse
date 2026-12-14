"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { findOverlappingBlockedDate } from "@/lib/supabase/blocked-dates";
import { generateSessionToken } from "@/lib/utils/formatters";
import { getReservationExpiry } from "@/lib/utils/dates";
import type { SlotType, TemporaryReservation } from "@/types/database";
import type { ActionResult } from "@/types";

/**
 * Create a 15-minute temporary reservation to hold the slot.
 * Called when user enters the booking wizard (Step 1 → Step 2).
 */
export async function createTemporaryReservation(params: {
  facilityId: string;
  bookingDate: string;
  slotType: SlotType;
  startTime?: string;
  endTime?: string;
  endDate?: string;
  quantity?: number;
}): Promise<ActionResult<{ sessionToken: string; expiresAt: string }>> {
  const db = createAdminClient();

  // First, clean up expired reservations for this facility (proactive cleanup)
  await db
    .from("temporary_reservations")
    .delete()
    .lt("expires_at", new Date().toISOString());

  // Check if any selected date is blocked for this facility (or all facilities)
  const blocked = await findOverlappingBlockedDate({
    facilityId: params.facilityId,
    startDate: params.bookingDate,
    endDate: params.endDate,
  });
  if (blocked) {
    return {
      success: false,
      error: `This facility is blocked on the selected date(s)${blocked.reason ? ` (${blocked.reason})` : ""}. Please choose another date.`,
    };
  }

  // Check for existing slot conflict with active bookings AND reservations
  const { data: isAvailable, error: checkError } = await db.rpc(
    "check_slot_availability",
    {
      p_facility_id: params.facilityId,
      p_booking_date: params.bookingDate,
      p_start_time: params.startTime ?? null,
      p_end_time: params.endTime ?? null,
      p_slot_type: params.slotType,
      p_exclude_id: null,
      p_end_date: params.endDate ?? null,
      p_quantity: params.quantity ?? 1,
    }
  );

  if (checkError || !isAvailable) {
    return { success: false, error: "Sorry, not enough rooms available for your selected dates. Please try a different date or reduce the quantity." };
  }

  const sessionToken = generateSessionToken();
  const expiresAt = getReservationExpiry();

  const { error } = await db.from("temporary_reservations").insert({
    facility_id: params.facilityId,
    booking_date: params.bookingDate,
    start_time: params.startTime ?? null,
    end_time: params.endTime ?? null,
    end_date: params.endDate ?? null,
    slot_type: params.slotType,
    quantity: params.quantity ?? 1,
    session_token: sessionToken,
    expires_at: expiresAt,
  });

  if (error) {
    console.error("[createTemporaryReservation]", error);
    return { success: false, error: "Failed to hold the slot. Please try again." };
  }

  return { success: true, data: { sessionToken, expiresAt } };
}

/**
 * Release a temporary reservation by session token.
 * Called when user exits the wizard without completing booking.
 */
export async function releaseTemporaryReservation(
  sessionToken: string
): Promise<ActionResult> {
  const db = createAdminClient();
  const { error } = await db
    .from("temporary_reservations")
    .delete()
    .eq("session_token", sessionToken);

  if (error) {
    return { success: false, error: "Failed to release reservation." };
  }
  return { success: true };
}

/**
 * Release all expired temporary reservations.
 * Called by the Vercel cron job every 5 minutes.
 */
export async function releaseExpiredReservations(): Promise<ActionResult<{ count: number }>> {
  const db = createAdminClient();
  const { data, error } = await db
    .from("temporary_reservations")
    .delete()
    .lt("expires_at", new Date().toISOString())
    .select("id");

  if (error) {
    console.error("[releaseExpiredReservations]", error);
    return { success: false, error: error.message };
  }

  return { success: true, data: { count: data?.length ?? 0 } };
}

/**
 * Get reservation by session token (to validate it's still valid for booking).
 */
export async function getReservationByToken(
  sessionToken: string
): Promise<TemporaryReservation | null> {
  const db = createAdminClient();
  const { data } = await db
    .from("temporary_reservations")
    .select("*")
    .eq("session_token", sessionToken)
    .gt("expires_at", new Date().toISOString())
    .single();

  return data ?? null;
}
