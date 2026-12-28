/** Tags for the cached autocomplete lists — expired via updateTag() by every action that writes a customer/product. */
export const CUSTOMER_DIRECTORY_TAG = "customer-directory";
export const PRODUCT_DIRECTORY_TAG = "product-directory";

/**
 * Backstop for writes that bypass the Server Actions (reseeding, SQL run by
 * hand): the directories refresh at least this often even with no updateTag().
 */
export const DIRECTORY_REVALIDATE_SECONDS = 60 * 60;
