import { Modal } from "./Modal";
import {
  ConnectionForm,
  type ConnectionFormMode,
  type ConnectionFormProps,
  type ConnectionIntent,
} from "./ConnectionForm";

export type { ConnectionFormMode, ConnectionIntent };
export type ConnectionModalProps = Omit<
  ConnectionFormProps,
  "variant" | "onDelete"
>;

export function ConnectionModal(props: ConnectionModalProps) {
  return (
    <Modal
      title={props.profile ? "Edit connection" : "New connection"}
      onCancel={props.onCancel}
      className="connection-modal"
    >
      <ConnectionForm {...props} variant="modal" />
    </Modal>
  );
}
