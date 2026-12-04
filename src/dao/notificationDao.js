const db = require('../config/database');

const createNotification = async ({ recipient_type, recipient_id, title, message, url = null }) => {
  try {
    const query = `
      INSERT INTO notifications (recipient_type, recipient_id, title, message, url)
      VALUES (?, ?, ?, ?, ?)
    `;
    const [result] = await db.query(query, [recipient_type, recipient_id, title, message, url]);
    return result.insertId;
  } catch (error) {
    console.error('Error creating notification:', error);
    // Non-blocking
    return null;
  }
};

const getRecipientScope = (recipientType, recipientId) => ({
  filter: recipientId
    ? 'recipient_type = ? AND (recipient_id = ? OR recipient_id IS NULL)'
    : 'recipient_type = ? AND recipient_id IS NULL',
  params: recipientId ? [recipientType, recipientId] : [recipientType],
});

const getNotificationLimit = (limit) => Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);

const getUserNotifications = async (recipient_type, recipient_id, limit = 20, before = null) => {
  try {
    const safeLimit = getNotificationLimit(limit);
    const { filter: recipientFilter, params: recipientParams } = getRecipientScope(recipient_type, recipient_id);
    let query = `SELECT * FROM notifications WHERE ${recipientFilter}`;
    const params = [...recipientParams];

    if (before !== null) {
      query += ` AND (created_at, id) < (
        SELECT created_at, id FROM notifications WHERE id = ? AND ${recipientFilter}
      )`;
      params.push(before, ...recipientParams);
    }

    query += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    params.push(safeLimit + 1);

    const [rows] = await db.query(query, params);
    const notifications = rows.slice(0, safeLimit);
    const nextCursor = rows.length > safeLimit ? notifications.at(-1).id : null;
    return { notifications, nextCursor };
  } catch (error) {
    console.error('Error fetching notifications:', error);
    throw error;
  }
};

const getNotificationsPage = async (recipientType, recipientId, limit, requestedPage, snapshot) => {
  const pageSize = getNotificationLimit(limit);
  const { filter, params } = getRecipientScope(recipientType, recipientId);
  const [[counts]] = await db.query(
    `SELECT COALESCE(MAX(id), 0) AS latestId,
      COUNT(CASE WHEN ? IS NULL OR id <= ? THEN 1 END) AS total,
      COUNT(CASE WHEN is_read = FALSE THEN 1 END) AS unreadCount
     FROM notifications WHERE ${filter}`,
    [snapshot, snapshot, ...params],
  );
  const { total, unreadCount } = counts;
  const snapshotId = snapshot ?? counts.latestId;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const [notifications] = await db.query(
    `SELECT * FROM notifications WHERE ${filter} AND id <= ?
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, snapshotId, pageSize, (page - 1) * pageSize],
  );
  return { notifications, unreadCount, pagination: { page, pageSize, total, totalPages, snapshot: snapshotId } };
};

const getUnreadCount = async (recipient_type, recipient_id) => {
  try {
    let query = `
      SELECT COUNT(*) as count FROM notifications 
      WHERE recipient_type = ? AND is_read = FALSE
    `;
    const params = [recipient_type];

    if (recipient_id) {
      query += ` AND (recipient_id = ? OR recipient_id IS NULL)`;
      params.push(recipient_id);
    } else {
      query += ` AND recipient_id IS NULL`;
    }

    const [rows] = await db.query(query, params);
    return rows[0].count;
  } catch (error) {
    console.error('Error counting unread notifications:', error);
    throw error;
  }
};

const markAsRead = async (id, recipient_type, recipient_id) => {
  try {
    let query = `
      UPDATE notifications SET is_read = TRUE 
      WHERE id = ? AND recipient_type = ?
    `;
    const params = [id, recipient_type];

    if (recipient_id) {
      query += ` AND (recipient_id = ? OR recipient_id IS NULL)`;
      params.push(recipient_id);
    } else {
      query += ` AND recipient_id IS NULL`;
    }

    const [result] = await db.query(query, params);
    return result.affectedRows > 0;
  } catch (error) {
    console.error('Error marking notification as read:', error);
    throw error;
  }
};

const markAllAsRead = async (recipient_type, recipient_id) => {
  try {
    let query = `
      UPDATE notifications SET is_read = TRUE 
      WHERE recipient_type = ? AND is_read = FALSE
    `;
    const params = [recipient_type];

    if (recipient_id) {
      query += ` AND (recipient_id = ? OR recipient_id IS NULL)`;
      params.push(recipient_id);
    } else {
      query += ` AND recipient_id IS NULL`;
    }

    const [result] = await db.query(query, params);
    return result.affectedRows;
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    throw error;
  }
};

module.exports = {
  createNotification,
  getUserNotifications,
  getNotificationsPage,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
};
