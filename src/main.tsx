import { createRoot } from 'react-dom/client';
import 'katex/dist/katex.min.css';
import 'react-image-crop/dist/ReactCrop.css';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);
