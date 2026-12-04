const fs = require("node:fs");
const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc, updateDoc, deleteDoc } = require("firebase/firestore");

async function main() {
  const env = await initializeTestEnvironment({
    projectId: "demo-cs-security",
    firestore: { rules: fs.readFileSync("firestore.rules", "utf8") },
  });
  try {
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "cs_users/staff-member"), { username: "staff", role: "一般使用者" });
      await setDoc(doc(db, "cs_users/admin-member"), { username: "admin", role: "後台管理者" });
      await setDoc(doc(db, "cs_users/disabled-member"), { username: "disabled", role: "一般使用者", isDisabled: true });
      await setDoc(doc(db, "cs_users/viewer-member"), { username: "viewer", role: "紀錄檢視者" });
      await setDoc(doc(db, "cs_records/closed"), {
        receiver: "staff", assignee: "", closedBy: "staff", progress: "結案",
        deleteRequest: { requestedBy: "staff", status: "pending", reason: "test" },
      });
      await setDoc(doc(db, "cs_settings/dropdowns"), {});
      await setDoc(doc(db, "cs_knowledge_discussions/thread"), {
        author: "admin", mentions: ["staff"], readBy: ["admin"],
      });
    });

    const anonymous = env.unauthenticatedContext().firestore();
    const unlinked = env.authenticatedContext("unknown").firestore();
    const staff = env.authenticatedContext("staff", { csProfileId: "staff-member" }).firestore();
    const admin = env.authenticatedContext("admin", { csProfileId: "admin-member" }).firestore();
    const disabled = env.authenticatedContext("disabled", { csProfileId: "disabled-member" }).firestore();
    const viewer = env.authenticatedContext("viewer", { csProfileId: "viewer-member" }).firestore();
    for (const db of [anonymous, unlinked, disabled]) {
      await assertFails(getDoc(doc(db, "cs_records/closed")));
      await assertFails(getDoc(doc(db, "cs_settings/dropdowns")));
      await assertFails(updateDoc(doc(db, "cs_records/closed"), { progress: "待處理" }));
    }
    await assertSucceeds(getDoc(doc(staff, "cs_records/closed")));
    await assertSucceeds(getDoc(doc(viewer, "cs_records/closed")));
    await assertFails(getDoc(doc(staff, "cs_users/staff-member")));
    await assertFails(getDoc(doc(admin, "cs_users/staff-member")));
    await assertFails(updateDoc(doc(staff, "cs_users/staff-member"), { role: "後台管理者" }));
    await assertSucceeds(updateDoc(doc(staff, "cs_users/staff-member"), { leaveStart: "2026-12-04" }));
    await assertSucceeds(updateDoc(doc(admin, "cs_users/staff-member"), { operationProxy: "delegate" }));
    await assertSucceeds(setDoc(doc(staff, "cs_records/new"), {
      receiver: "staff", progress: "結案", closedBy: "staff",
    }));
    await assertFails(setDoc(doc(viewer, "cs_records/new-viewer"), {
      receiver: "viewer", progress: "結案", closedBy: "viewer",
    }));
    await assertFails(setDoc(doc(staff, "cs_records/forged"), {
      receiver: "staff", progress: "結案", closedBy: "someone-else",
    }));
    await assertFails(updateDoc(doc(staff, "cs_records/closed"), { closedBy: "forged" }));
    await assertFails(updateDoc(doc(staff, "cs_records/closed"), { "deleteRequest.status": "approved" }));
    await assertFails(deleteDoc(doc(staff, "cs_records/closed")));
    await assertSucceeds(updateDoc(doc(admin, "cs_records/closed"), {
      "deleteRequest.status": "approved", isDeleted: true, deletedBy: "admin",
    }));
    await assertFails(updateDoc(doc(admin, "cs_records/closed"), { "deleteRequest.status": "pending" }));
    await assertFails(updateDoc(doc(staff, "cs_knowledge_discussions/thread"), { readBy: ["staff"] }));
    await assertSucceeds(updateDoc(doc(staff, "cs_knowledge_discussions/thread"), { readBy: ["admin", "staff"] }));
    console.log("Firestore access checks passed");
  } finally {
    await env.cleanup();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
