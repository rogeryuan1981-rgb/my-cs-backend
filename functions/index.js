const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const axios = require("axios");
const { queryRecords, reportRecords, authorize, ROLES } = require("./recordQueries");
const { logger } = require("firebase-functions");
const { calculateWorkingHours, getTaipeiDateString, resolveNotificationTarget, wasNotifiedToday } = require("./overdue");

// 初始化 Firebase Admin SDK
admin.initializeApp();
const db = admin.firestore();

// 從環境變數讀取 LINE Channel Access Token
const LINE_ACCESS_TOKEN = process.env.LINE_ACCESS_TOKEN;

/**
 * 核心邏輯：處理逾期案件並發送通知
 */
async function processOverdueTickets(isManual = false) {
  try {
    console.log(`開始執行【每日整合版 (支援假日排除與代理人)】逾期案件檢查排程... (手動觸發: ${isManual})`);

    const settingsDoc = await db.collection("cs_settings").doc("dropdowns").get();
    const overdueHours = settingsDoc.exists && settingsDoc.data().overdueHours 
      ? settingsDoc.data().overdueHours 
      : 24;
    
    const holidays = settingsDoc.exists && settingsDoc.data().holidays ? settingsDoc.data().holidays : [];

    const now = new Date().getTime();
    // 取得台灣時間的「今天日期」(YYYY-MM-DD)
    const todayString = getTaipeiDateString(now);
    
    // 【新增機制】檢查今天是否為國定假日 (若手動觸發則無視放假)
    const isTodayHoliday = holidays.some(h => todayString >= h.start && todayString <= h.end);
    if (isTodayHoliday && !isManual) {
       console.log("今天是設定的國定假日，自動排程暫停發送推播。");
       return { userNotifiedCount: 0, totalTicketsMarked: 0 };
    }

    // 假日先短路，再讀取案件；select 只傳送逾期判斷與通知實際需要的欄位。
    const recordsSnapshot = await db.collection("cs_records")
      .where("progress", "!=", "結案")
      .select("ticketId", "instName", "progress", "assignee", "receiver", "receiveTime", "isDeleted", "notifiedOverdue", "notifiedAt")
      .get();
    console.log(`逾期排程候選案件讀取 ${recordsSnapshot.size} 筆。`);

    const overdueTickets = [];

    recordsSnapshot.forEach((doc) => {
      const data = doc.data();
      
      // 排除邏輯刪除的案件
      if (data.isDeleted) return; 

      // 如果是「自動排程」，才檢查今天是否已經通知過。若是「手動觸發」，則強制無視標記發送！
      if (!isManual && wasNotifiedToday(data, todayString)) return;

      const receiveTime = new Date(data.receiveTime).getTime();
      if (!Number.isFinite(receiveTime)) {
        console.warn(`案件 ${doc.id} 的 receiveTime 無效，已略過。`);
        return;
      }
      // 將設定的假日列表傳入計算
      const workingDiffHours = calculateWorkingHours(receiveTime, now, holidays);

      if (workingDiffHours > overdueHours) {
        overdueTickets.push({ id: doc.id, ref: doc.ref, ...data });
      }
    });

    if (overdueTickets.length === 0) {
      console.log("目前無需要通知的逾期案件。");
      return { userNotifiedCount: 0, totalTicketsMarked: 0 };
    }

    const usersSnapshot = await db.collection("cs_users")
      .select("username", "isDisabled", "leaveStart", "leaveEnd", "delegateUser", "lineUserId")
      .get();
    const usersData = {}; // 存放完整用戶資訊 (包含代理人與 UID)
    usersSnapshot.forEach(doc => {
      const u = doc.data();
      if (u.isDisabled !== true) {
        usersData[u.username] = u;
      }
    });

    if (!LINE_ACCESS_TOKEN) {
      console.error("尚未設定 LINE_ACCESS_TOKEN，無法發送訊息。");
      return { userNotifiedCount: 0, totalTicketsMarked: 0 };
    }

    const ticketsByUser = {};
    for (const ticket of overdueTickets) {
      const { targetUser, originalUser } = resolveNotificationTarget(ticket, usersData, todayString);

      if (!ticketsByUser[targetUser]) {
        ticketsByUser[targetUser] = [];
      }
      // 將代理資訊附加進去
      ticketsByUser[targetUser].push({ ...ticket, originalUser });
    }

    const batch = db.batch();
    let userNotifiedCount = 0;
    let totalTicketsMarked = 0;

    for (const [targetUser, tickets] of Object.entries(ticketsByUser)) {
      // 從用戶資料中取得該負責人的 LINE UID
      const lineUserId = usersData[targetUser]?.lineUserId;

      if (lineUserId) {
        let message = `⚠️ 【每日逾期案件總覽】\n${isManual ? '管理員提醒！' : '早安！'}您目前有 ${tickets.length} 件超過 ${overdueHours} 小時未結案的紀錄：\n\n`;
        
        tickets.forEach((t, index) => {
          const delegateText = t.originalUser ? ` (原負責: ${t.originalUser})` : '';
          message += `${index + 1}. [${t.ticketId || t.id.slice(0,8)}] ${t.instName}${delegateText}\n   進度：${t.progress}\n`;
        });
        
        message += `\n請盡速登入系統處理，謝謝！`;

        try {
          await axios.post('https://api.line.me/v2/bot/message/push', {
            to: lineUserId,
            messages: [{ type: 'text', text: message }]
          }, {
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${LINE_ACCESS_TOKEN}`
            }
          });

          // 發送成功後，更新最後通知時間為現在
          for (const t of tickets) {
            batch.update(t.ref, { 
              notifiedOverdue: true, 
              notifiedAt: new Date().toISOString() 
            });
            totalTicketsMarked++;
          }
          userNotifiedCount++;

        } catch (lineErr) {
          console.error(`發送整合訊息給 ${targetUser} 失敗:`, lineErr.response?.data || lineErr.message);
        }
      }
    }

    if (totalTicketsMarked > 0) {
      await batch.commit();
      console.log(`成功發送給 ${userNotifiedCount} 位同仁，並標記了 ${totalTicketsMarked} 筆逾期案件。`);
    } else {
      console.log("逾期案件的負責人皆未綁定 LINE UID，略過發送。");
    }

    return { userNotifiedCount, totalTicketsMarked };

  } catch (error) {
    console.error("執行核心排程發生嚴重錯誤:", error);
    throw error;
  }
}

/**
 * 每日逾期案件整合檢查排程 (排除六日)
 * 設定為：台灣時間【每週一到週五】早上 09:00 執行一次 (Cron: "0 9 * * 1-5")
 */
exports.checkOverdueTickets = onSchedule({
  schedule: "0 9 * * 1-5",
  timeZone: "Asia/Taipei"
}, async (event) => {
  await processOverdueTickets(false);
});

/**
 * 供前端網頁「強制觸發」的手動執行函式
 */
exports.manualTriggerOverdue = onCall({
  cors: true
}, async (request) => {
  const profile = await authorize(db, request);
  if (profile.role !== ROLES.ADMIN) throw new HttpsError('permission-denied', '只有後台管理者可以手動發送逾期通知');
  
  try {
    const result = await processOverdueTickets(true);
    return { 
      success: true, 
      notifiedCount: result.userNotifiedCount, 
      markedCount: result.totalTicketsMarked 
    };
  } catch (error) {
    console.error("手動觸發發生錯誤:", error);
    throw new HttpsError('internal', '執行強制觸發時發生錯誤');
  }
});

/**
 * 清單用：預設條件走索引與 startAfter 游標；相容性搜尋只在使用者輸入搜尋、
 * 結案日篩選或非預設排序時按需執行。
 */
exports.queryRecords = onCall({ cors: true }, async (request) => {
  const result = await queryRecords(db, request);
  console.log("queryRecords", { strategy: result.strategy, returned: result.records.length, totalCount: result.totalCount });
  return result;
});

/** 統計與匯出用：只有開啟報表或按下匯出時才讀取完整指定範圍。 */
exports.reportRecords = onCall({ cors: true, timeoutSeconds: 120, memory: "512MiB" }, async (request) => {
  const result = await reportRecords(db, request);
  logger.info("Customer service records report read", {
    actorUid: request.auth?.uid,
    strategy: result.strategy,
    returned: result.records.length,
    hasMore: Boolean(result.reportCursor),
    requestedExport: request.data?.reportType === "export",
  });
  return result;
});

function publicProfile(user) {
  const fields = [
    "id", "username", "role", "isDisabled", "photoURL", "region", "canAssignWhenClosed",
    "operationProxy", "leaveStart", "leaveEnd", "delegateUser", "forcePasswordChange",
  ];
  return Object.fromEntries(fields.filter((field) => user[field] !== undefined).map((field) => [field, user[field]]));
}

exports.openCsSession = onCall({ cors: true }, async (request) => {
  let user;
  try {
    user = await authorize(db, request);
  } catch (error) {
    if (error.code === "permission-denied" && request.auth?.uid) {
      logger.warn("Customer service session denied", { actorUid: request.auth.uid });
    }
    throw error;
  }
  logger.info("Customer service session opened", { actorUid: request.auth.uid });
  if (request.auth.token.csProfileId !== user.id) {
    const authUser = await admin.auth().getUser(request.auth.uid);
    await admin.auth().setCustomUserClaims(request.auth.uid, {
      ...authUser.customClaims,
      csProfileId: user.id,
    });
    return { profile: publicProfile(user), refreshToken: true };
  }
  return { profile: publicProfile(user), refreshToken: false };
});

exports.listCsDirectory = onCall({ cors: true }, async (request) => {
  const user = await authorize(db, request);
  const snapshot = await db.collection("cs_users").get();
  return {
    users: snapshot.docs.map((entry) => {
      const data = entry.data();
      const profile = publicProfile({ ...data, id: entry.id });
      if (user.role === ROLES.ADMIN) profile.lineUserId = data.lineUserId || "";
      return profile;
    }),
  };
});

exports.createCsUser = onCall({ cors: true }, async (request) => {
  const actor = await authorize(db, request);
  if (actor.role !== ROLES.ADMIN) throw new HttpsError("permission-denied", "只有管理員可以新增帳號");
  const { newUsername, password, role, lineUserId = "" } = request.data || {};
  const username = typeof newUsername === "string" ? newUsername.trim() : "";
  if (!username || username.length > 80 || typeof password !== "string" || password.length < 6
      || !Object.values(ROLES).includes(role) || typeof lineUserId !== "string") {
    throw new HttpsError("invalid-argument", "帳號、密碼或權限資料不正確");
  }
  const existing = await db.collection("cs_users").where("username", "==", username).limit(1).get();
  if (!existing.empty) throw new HttpsError("already-exists", "帳號名稱已存在");

  const email = `${encodeURIComponent(username).replace(/%/g, "_")}@cs.local`.toLowerCase();
  let authUser;
  try {
    authUser = await admin.auth().createUser({ email, password });
  } catch (error) {
    if (error.code === "auth/email-already-exists") throw new HttpsError("already-exists", "登入帳號已存在，請檢查 Firebase Authentication");
    throw error;
  }

  const profileRef = db.collection("cs_users").doc(authUser.uid);
  await profileRef.create({
    username, role, authUid: authUser.uid, lineUserId: lineUserId.trim(),
    createdAt: new Date().toISOString(), region: "", forcePasswordChange: true,
  });
  logger.info("Customer service account provisioned", { actorUid: request.auth.uid, profileId: profileRef.id });
  return { created: true };
});

async function mayMaintainRecord(transaction, record, user) {
  if (user.role === ROLES.ADMIN) return true;
  const owners = [...new Set([record.receiver, record.assignee].filter(Boolean))];
  if (owners.includes(user.username)) return true;
  if (owners.length === 0) return false;
  const profiles = await transaction.get(db.collection("cs_users").where("username", "in", owners));
  return profiles.docs.some((profile) => profile.get("operationProxy") === user.username);
}

exports.updateCsCaseMaintenance = onCall({ cors: true }, async (request) => {
  const user = await authorize(db, request);
  if (![ROLES.USER, ROLES.ADMIN].includes(user.role)) {
    throw new HttpsError("permission-denied", "沒有案件維護權限");
  }
  const { recordId, expectedProgress, updates } = request.data || {};
  if (typeof recordId !== "string" || !recordId || recordId.includes("/")
      || !updates || typeof updates.progress !== "string" || !updates.progress) {
    throw new HttpsError("invalid-argument", "案件維護資料不完整");
  }
  const fields = [
    "progress", "assignee", "extraInfo", "instCode", "instName", "instLevel", "replies", "replyContent", "editLogs",
  ];
  const recordRef = db.collection("cs_records").doc(recordId);
  await db.runTransaction(async (transaction) => {
    const record = (await transaction.get(recordRef)).data();
    if (!record || record.isDeleted || record.progress !== expectedProgress
        || (record.progress === "結案" && record.instCode !== "999")) {
      throw new HttpsError("failed-precondition", "案件狀態已變更，請重新開啟");
    }
    if (!(await mayMaintainRecord(transaction, record, user))) {
      throw new HttpsError("permission-denied", "沒有此案件的維護權限");
    }
    const changes = Object.fromEntries(fields.filter((field) => Object.hasOwn(updates, field))
      .map((field) => [field, updates[field]]));
    if (changes.progress === "結案") {
      changes.assignee = "";
      if (record.progress !== "結案") {
        changes.closedBy = record.assignee || user.username;
        changes.closeTime = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);
      } else if (record.assignee && !record.closedBy) {
        changes.closedBy = record.assignee;
      }
    } else if (record.progress === "結案") {
      changes.closedBy = "";
      changes.closeTime = "";
    }
    transaction.update(recordRef, changes);
  });
  return { updated: true };
});

exports.requestClosedCaseDeletion = onCall({ cors: true }, async (request) => {
  const user = await authorize(db, request);
  if (![ROLES.USER, ROLES.ADMIN].includes(user.role)) {
    logger.warn("Case deletion request denied", { actorUid: request.auth.uid, code: "role" });
    throw new HttpsError("permission-denied", "沒有申請刪除權限");
  }

  const { recordId, reason, expectedProgress = "結案" } = request.data || {};
  if (typeof recordId !== "string" || !recordId.trim() || recordId.includes("/")
      || typeof reason !== "string" || !reason.trim() || reason.length > 5000) {
    throw new HttpsError("invalid-argument", "請提供案件與刪除申請原因（最多 5,000 字）");
  }

  const recordRef = db.collection("cs_records").doc(recordId);
  try {
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(recordRef);
      const record = snapshot.data();
      if (!record || record.isDeleted || record.progress !== expectedProgress) {
        throw new HttpsError("failed-precondition", "案件目前無法申請刪除");
      }

      if (record.progress === "結案") {
        const finalHandler = record.assignee || record.closedBy;
        if (!finalHandler) {
          throw new HttpsError("failed-precondition", "案件缺少最終處理人");
        }
        if (finalHandler !== user.username) {
          const handlers = await transaction.get(db.collection("cs_users").where("username", "==", finalHandler).limit(2));
          if (handlers.size !== 1 || handlers.docs[0].get("operationProxy") !== user.username) {
            throw new HttpsError("permission-denied", "只有最終處理人或其代理人可以申請");
          }
        }
      } else if (!(await mayMaintainRecord(transaction, record, user))) {
        throw new HttpsError("permission-denied", "沒有此案件的申請權限");
      }
      if (["pending", "approved"].includes(record.deleteRequest?.status)) {
        throw new HttpsError("already-exists", "案件已有刪除申請");
      }

      const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
      transaction.update(recordRef, {
        deleteRequest: {
          status: "pending",
          reason: reason.trim(),
          requestedBy: user.username,
          requestTime: taipeiNow.toISOString().slice(0, 16),
        },
      });
    });
  } catch (error) {
    if (error.code === "permission-denied") {
      logger.warn("Case deletion request denied", { actorUid: request.auth.uid, code: "eligibility" });
    }
    throw error;
  }
  logger.info("Case deletion request submitted", { actorUid: request.auth.uid, recordId });
  return { submitted: true };
});

function initialCloseHandler(record) {
  if (record.progress !== "結案" || record.isDeleted || record.isImported) return "";
  const receiver = record.receiver;
  if (typeof receiver !== "string" || !receiver.trim() || receiver.startsWith("系統")) return "";

  const createdAt = Date.parse(record.createdAt);
  if (!Number.isFinite(createdAt) || typeof record.closeTime !== "string") return "";
  const taipeiCreatedMinute = new Date(createdAt + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);
  if (record.closeTime.trim().replace(" ", "T") !== taipeiCreatedMinute) return "";
  if (record.assignee || (record.closedBy && record.closedBy !== receiver)) return "";

  const replies = Array.isArray(record.replies) ? record.replies : [];
  const conflictingReply = replies.some((reply) =>
    reply?.user && reply.user !== receiver && String(reply.time || "").slice(0, 16) <= taipeiCreatedMinute);
  return conflictingReply ? "" : receiver;
}

exports.backfillInitialCaseHandlers = onCall({ cors: true, timeoutSeconds: 120 }, async (request) => {
  const actor = await authorize(db, request);
  if (actor.role !== ROLES.ADMIN) {
    throw new HttpsError("permission-denied", "只有後台管理者可以執行舊案件補填");
  }
  const { dryRun, cursor = "" } = request.data || {};
  if (typeof dryRun !== "boolean" || typeof cursor !== "string" || cursor.includes("/")) {
    throw new HttpsError("invalid-argument", "缺少補填模式或分頁資訊");
  }

  const pageSize = 200;
  const collection = db.collection("cs_records");
  let query = collection.where("progress", "==", "結案").orderBy(admin.firestore.FieldPath.documentId());
  if (cursor) query = query.startAfter(cursor);
  const page = await query.select("progress", "receiver", "assignee", "closedBy", "closeTime",
    "createdAt", "isDeleted", "isImported", "replies").limit(pageSize).get();
  const totals = { checked: page.size, eligible: 0, updated: 0, needsReview: 0, changedSinceScan: 0 };
  for (const item of page.docs) {
    const record = item.data();
    const handler = initialCloseHandler(record);
    if (!handler) {
      if (!record.isDeleted && !record.assignee && !record.closedBy) totals.needsReview++;
      continue;
    }
    totals.eligible++;
    if (dryRun) continue;
    const updated = await db.runTransaction(async (transaction) => {
      const latest = (await transaction.get(item.ref)).data();
      if (!latest || initialCloseHandler(latest) !== handler) return false;
      transaction.update(item.ref, { assignee: handler, closedBy: handler });
      return true;
    });
    if (updated) totals.updated++;
    else totals.changedSinceScan++;
  }
  if (!dryRun) logger.info("Historical initial case handlers backfilled", { actorUid: request.auth.uid, ...totals });
  const nextCursor = page.size === pageSize ? page.docs[page.docs.length - 1].id : "";
  return { ...totals, nextCursor };
});
