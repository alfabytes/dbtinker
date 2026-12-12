import { Modal } from "./Modal";
import {
  ConnectionForm,
  type ConnectionFormMode,
  type ConnectionFormProps,
  type ConnectionIntent,
} from "./ConnectionForm";

export type { ConnectionFormMode, ConnectionIntent };
export interface ConnectionModalProps extends ConnectionFormProps {
  hidden?: boolean;
}

export function ConnectionModal({ hidden, ...props }: ConnectionModalProps) {
  const creating = props.isNew ?? !props.profile;
  return (
    <Modal
      title={creating ? "New connection" : "Edit connection"}
      onCancel={props.onCancel}
      className="connection-modal"
      hidden={hidden}
      flushBody
    >
      <ConnectionForm {...props} />
    </Modal>
  );
}
