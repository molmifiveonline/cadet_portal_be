const { LEGACY_DOCUMENTS } = require('./onboardingRules');

const ensureOnboardingDocuments = async (db, addColumn) => {
  await addColumn('onboarding', 'document_checklist', 'JSON NULL');
  await db.query(`CREATE TABLE IF NOT EXISTS onboarding_document_master (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(150) NOT NULL UNIQUE,
    is_active TINYINT(1) NOT NULL DEFAULT 1
  ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [migration] = await connection.query(
      'INSERT IGNORE INTO allocation_workflow_migrations (name) VALUES (?)',
      ['onboarding-documents-v1'],
    );
    if (migration.affectedRows) {
      await connection.query(
        'INSERT INTO onboarding_document_master (id,name) VALUES ?',
        [LEGACY_DOCUMENTS.map(({ id, name }) => [id, name])],
      );
      const documents = LEGACY_DOCUMENTS.map(({ id }) =>
        `JSON_OBJECT('id', ?, 'name', ?, 'verified', COALESCE(${id},0))`,
      );
      await connection.query(
        `UPDATE onboarding SET document_checklist = JSON_ARRAY(${documents.join(', ')})
         WHERE document_checklist IS NULL`,
        LEGACY_DOCUMENTS.flatMap(({ id, name }) => [id, name]),
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = { ensureOnboardingDocuments };
