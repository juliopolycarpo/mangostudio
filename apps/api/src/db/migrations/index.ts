import { initialSchema } from './001_initial_schema';
import { addInteractionMode } from './002_add_interaction_mode';
import { addSecretMetadata } from './003_add_secret_metadata';
import { addIndexes } from './004_add_indexes';
import { multiConnectors } from './005_multi_connectors';
import { authTables } from './006_auth_tables';
import { addUserOwnership } from './007_add_user_ownership';
import { providerFields } from './008_provider_fields';
import { openaiProviderSplit } from './009_openai_provider_split';
import { openaiAuthContext } from './010_openai_auth_context';
import { messageParts } from './011_message_parts';
import { chatProviderState } from './012_chat_provider_state';
import { chatContextState } from './013_chat_context_state';
import { userProviderSettings } from './014_user_provider_settings';
import { userToolSettings } from './015_user_tool_settings';
import { generatedImages } from './016_generated_images';
import { chatAttachments } from './017_chat_attachments';
import { userAppSettings } from './018_user_app_settings';
import { observabilitySnapshot } from './019_observability_snapshot';
import { userAgentSettings } from './020_user_agent_settings';
import { chatAgentSelection } from './021_chat_agent_selection';
import { connectorUsageSamples } from './022_connector_usage_samples';
import { userSkillSettings } from './023_user_skill_settings';
import { mcpServers } from './024_mcp_servers';
import { chatTodos } from './025_chat_todos';
import { chatWorkdir } from './026_chat_workdir';
import { chatRestrictToolsToWorkdir } from './027_chat_restrict_tools_to_workdir';
import { fileCheckpoints } from './028_file_checkpoints';
import { environmentInstallRuns } from './029_environment_install_runs';
import { libraryLocationSettings } from './030_library_location_settings';
import { libraryDivergenceAcks } from './031_library_divergence_acks';
import { profileScopedRows } from './032_profile_scoped_rows';
import { profileScopedAppSettings } from './033_profile_scoped_app_settings';
import { scopedLibraryLocationSettings } from './034_scoped_library_location_settings';
import { apiKeys } from './035_api_keys';
import { userToolIdentities } from './036_user_tool_identities';
import { toolIdentityImages } from './037_tool_identity_images';
import { environmentEntities } from './038_environment_entities';
import { fileCheckpointEnvironment } from './039_file_checkpoint_environment';
import { runtimePairingTokens } from './040_runtime_pairing_tokens';
import { mcpServerEnvironment } from './041_mcp_server_environment';
import { environmentAllowInstalls } from './042_environment_allow_installs';
import { libraryBackups } from './043_library_backups';
import { chatRunner } from './044_chat_runner';
import { externalSessionContinuations } from './045_external_session_continuations';
import { chatRunnerPermissions } from './046_chat_runner_permissions';
import { externalSessionIsolation } from './047_external_session_isolation';
import { externalAgentDisclosures } from './048_external_agent_disclosures';
import { externalAccountLimitsCache } from './049_external_account_limits_cache';
import { externalSessionAdoption } from './050_external_session_adoption';
import { messageUncheckpointedSources } from './051_message_uncheckpointed_sources';
import { clearStaleDivergenceAcks } from './052_clear_stale_divergence_acks';
import { activityEvents } from './053_activity_events';
import { environmentToolchains } from './054_environment_toolchains';
import { chatRunnerModel } from './055_chat_runner_model';
import { externalTurnAttempts } from './056_external_turn_attempts';
import { dropAttemptConnectionRevision } from './057_drop_attempt_connection_revision';
import { messagesGeneratingIndex } from './058_messages_generating_index';
import { externalContinuationUnresumable } from './059_external_continuation_unresumable';
import { productOperations } from './060_product_operations';
import { removeOrphanEnvironmentToolchains } from './061_remove_orphan_environment_toolchains';
import { environmentToolchainRevision } from './062_environment_toolchain_revision';
import { messagesOrderedReadIndexes } from './063_messages_ordered_read_indexes';
import { chatsUserUpdatedIndex } from './064_chats_user_updated_index';
import { messageCheckpointDeltas } from './065_message_checkpoint_deltas';
import { chatSearchText } from './066_chat_search_text';
import { messageExpandedText } from './067_message_expanded_text';
import { fileCheckpointSource } from './068_file_checkpoint_source';
import { messageCascadeLookupIndexes } from './069_message_cascade_lookup_indexes';
import { fileCheckpointBlobKeyIndex } from './070_file_checkpoint_blob_key_index';
import { systemInstallOwner } from './071_system_install_owner';
import { carryAppTurnSettingsToProviders } from './072_carry_app_turn_settings_to_providers';
import { fileCheckpointMode } from './073_file_checkpoint_mode';
import { accountDeletions } from './074_account_deletions';
import { storedFileLookupIndexes } from './075_stored_file_lookup_indexes';
import { fileCheckpointOwner } from './076_file_checkpoint_owner';
import { forgetDefaultImageTimeout } from './077_forget_default_image_timeout';
import { mcpServerSecretSlot } from './078_mcp_server_secret_slot';
import { pendingRemovals } from './079_pending_removals';
import { messagePendingWrites } from './080_message_pending_writes';
import { chatAttachmentChatIndex } from './081_chat_attachment_chat_index';

export const allMigrations = {
  '001_initial_schema': initialSchema,
  '002_add_interaction_mode': addInteractionMode,
  '003_add_secret_metadata': addSecretMetadata,
  '004_add_indexes': addIndexes,
  '005_multi_connectors': multiConnectors,
  '006_auth_tables': authTables,
  '007_add_user_ownership': addUserOwnership,
  '008_provider_fields': providerFields,
  '009_openai_provider_split': openaiProviderSplit,
  '010_openai_auth_context': openaiAuthContext,
  '011_message_parts': messageParts,
  '012_chat_provider_state': chatProviderState,
  '013_chat_context_state': chatContextState,
  '014_user_provider_settings': userProviderSettings,
  '015_user_tool_settings': userToolSettings,
  '016_generated_images': generatedImages,
  '017_chat_attachments': chatAttachments,
  '018_user_app_settings': userAppSettings,
  '019_observability_snapshot': observabilitySnapshot,
  '020_user_agent_settings': userAgentSettings,
  '021_chat_agent_selection': chatAgentSelection,
  '022_connector_usage_samples': connectorUsageSamples,
  '023_user_skill_settings': userSkillSettings,
  '024_mcp_servers': mcpServers,
  '025_chat_todos': chatTodos,
  '026_chat_workdir': chatWorkdir,
  '027_chat_restrict_tools_to_workdir': chatRestrictToolsToWorkdir,
  '028_file_checkpoints': fileCheckpoints,
  '029_environment_install_runs': environmentInstallRuns,
  '030_library_location_settings': libraryLocationSettings,
  '031_library_divergence_acks': libraryDivergenceAcks,
  '032_profile_scoped_rows': profileScopedRows,
  '033_profile_scoped_app_settings': profileScopedAppSettings,
  '034_scoped_library_location_settings': scopedLibraryLocationSettings,
  '035_api_keys': apiKeys,
  '036_user_tool_identities': userToolIdentities,
  '037_tool_identity_images': toolIdentityImages,
  '038_environment_entities': environmentEntities,
  '039_file_checkpoint_environment': fileCheckpointEnvironment,
  '040_runtime_pairing_tokens': runtimePairingTokens,
  '041_mcp_server_environment': mcpServerEnvironment,
  '042_environment_allow_installs': environmentAllowInstalls,
  '043_library_backups': libraryBackups,
  '044_chat_runner': chatRunner,
  '045_external_session_continuations': externalSessionContinuations,
  '046_chat_runner_permissions': chatRunnerPermissions,
  '047_external_session_isolation': externalSessionIsolation,
  '048_external_agent_disclosures': externalAgentDisclosures,
  '049_external_account_limits_cache': externalAccountLimitsCache,
  '050_external_session_adoption': externalSessionAdoption,
  '051_message_uncheckpointed_sources': messageUncheckpointedSources,
  '052_clear_stale_divergence_acks': clearStaleDivergenceAcks,
  '053_activity_events': activityEvents,
  '054_environment_toolchains': environmentToolchains,
  '055_chat_runner_model': chatRunnerModel,
  '056_external_turn_attempts': externalTurnAttempts,
  '057_drop_attempt_connection_revision': dropAttemptConnectionRevision,
  '058_messages_generating_index': messagesGeneratingIndex,
  '059_external_continuation_unresumable': externalContinuationUnresumable,
  '060_product_operations': productOperations,
  '061_remove_orphan_environment_toolchains': removeOrphanEnvironmentToolchains,
  '062_environment_toolchain_revision': environmentToolchainRevision,
  '063_messages_ordered_read_indexes': messagesOrderedReadIndexes,
  '064_chats_user_updated_index': chatsUserUpdatedIndex,
  '065_message_checkpoint_deltas': messageCheckpointDeltas,
  '066_chat_search_text': chatSearchText,
  '067_message_expanded_text': messageExpandedText,
  '068_file_checkpoint_source': fileCheckpointSource,
  '069_message_cascade_lookup_indexes': messageCascadeLookupIndexes,
  '070_file_checkpoint_blob_key_index': fileCheckpointBlobKeyIndex,
  '071_system_install_owner': systemInstallOwner,
  '072_carry_app_turn_settings_to_providers': carryAppTurnSettingsToProviders,
  '073_file_checkpoint_mode': fileCheckpointMode,
  '074_account_deletions': accountDeletions,
  '075_stored_file_lookup_indexes': storedFileLookupIndexes,
  '076_file_checkpoint_owner': fileCheckpointOwner,
  '077_forget_default_image_timeout': forgetDefaultImageTimeout,
  '078_mcp_server_secret_slot': mcpServerSecretSlot,
  '079_pending_removals': pendingRemovals,
  '080_message_pending_writes': messagePendingWrites,
  '081_chat_attachment_chat_index': chatAttachmentChatIndex,
};
