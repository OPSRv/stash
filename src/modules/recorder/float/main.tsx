import ReactDOM from 'react-dom/client';

import '../../../styles/tokens.css';
import { installContextMenuGuard } from '../../../shared/contextMenuGuard';
import { CameraFloat } from './CameraFloat';

// Entry of the `camera-float` window (camera.html). Deliberately tiny: only
// the preview, its protocol and a few shared primitives — never the Recorder
// shell or engine.
installContextMenuGuard(window);

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<CameraFloat />);
