import { createAdminClient } from "@/lib/supabase/admin";

const SOCIETY_ID = process.env.NEXT_PUBLIC_SOCIETY_ID!;

export interface OverlappingBlockedDate {
  id: string;
  facility_id: string | null;
  start_date: string;
  end_date: string;
  reason: string | null;
}

/**
 * Check whether a facility (or all facilities when facility_id is NULL) has
 * any blocked_dates entry overlapping [startDate, endDate].
 */
export async function findOverlappingBlockedDate(params: {
  facilityId: string;
  startDate: string;
  endDate?: string | null;
}): Promise<OverlappingBlockedDate | null> {
  const db = createAdminClient();
  const effectiveEnd = params.endDate || params.startDate;

  const { data } = await db
    .from("blocked_dates")
    .select("id, facility_id, start_date, end_date, reason")
    .eq("society_id", SOCIETY_ID)
    .or(`facility_id.eq.${params.facilityId},facility_id.is.null`)
    .lte("start_date", effectiveEnd)
    .gte("end_date", params.startDate)
    .limit(1)
    .maybeSingle();

  return data ?? null;
}
