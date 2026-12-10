import {createElement,Table,FileText,MessageSquare,Bell,Users,Webhook,Folder,Calendar,ShoppingCart,Package,Database,BookOpen,Briefcase,Image,Tag,ChartColumn,ReceiptText,ClipboardList,Mail,Globe,House,List,Star,Bookmark,Search} from 'lucide';
import {TABLE_ICONS} from './src/mcp/tableIconCatalog.ts';

export {TABLE_ICONS};
const icons={'table':Table,'file-text':FileText,'message-square':MessageSquare,'bell':Bell,'users':Users,'webhook':Webhook,'folder':Folder,'calendar':Calendar,'shopping-cart':ShoppingCart,'package':Package,'database':Database,'book-open':BookOpen,'briefcase':Briefcase,'image':Image,'tag':Tag,'chart-column':ChartColumn,'receipt-text':ReceiptText,'clipboard-list':ClipboardList,'mail':Mail,'globe':Globe,'home':House,'list':List,'star':Star,'bookmark':Bookmark,'search':Search};

export function createTableIcon(name='table',className='internal-nav-icon') {
  const key=Object.hasOwn(icons,name)?name:'table';
  return createElement(icons[key],{class:className,'aria-hidden':'true',focusable:'false','data-table-icon':key,width:20,height:20,'stroke-width':1.7});
}
