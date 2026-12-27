"use server";

import { revalidatePath } from "next/cache";
import { rest } from "@/lib/personal/db";
import { isAuthed } from "@/lib/personal/auth";

export async function setPaused(formData: FormData) {
  if (!(await isAuthed())) return;
  await rest("investing_state?id=eq.1", {
    method: "PATCH",
    body: JSON.stringify({ paused: formData.get("paused") === "true" }),
    prefer: "return=minimal",
  });
  revalidatePath("/investing");
}
